import type { IFeatureModule } from '../../core/moduleRegistry';
import {
  INVENTORY_CACHE_KEY,
  isReferenceProtectionBlocked,
  readInventoryCache,
} from '../../core/inventoryCache';
import {
  getAutoCleanupVersionBlockedMessage,
  getKeyDeletionProtectionBlockedMessage,
  InventoryDeletionBlockedError,
} from '../../core/inventoryDeletion';
import {
  getUnsupportedSbgVersion,
  isSbgVersionVerified,
  onSbgVersionChange,
} from '../../core/gameVersion';
import { isReferenceMassDeleteBlockedByLegacyMigration } from '../../core/refsDeletionMigrationGate';
import type { IDeletionEntry } from './cleanupCalculator';
import { shouldRunCleanup, calculateDeletions, formatDeletionSummary } from './cleanupCalculator';
import type { ICleanupLimits } from './cleanupSettings';
import { loadCleanupSettings } from './cleanupSettings';
import { initCleanupSettingsUi, destroyCleanupSettingsUi } from './cleanupSettingsUi';
import { installNativeGarbageGuard, uninstallNativeGarbageGuard } from './nativeGarbageGuard';
import {
  deleteInventoryItems,
  isInternalInventoryCacheWrite,
  updateInventoryCache,
  updateDomInventoryCount,
  updatePointRefCount,
} from './inventoryApi';
import { installSlowRefsDelete, uninstallSlowRefsDelete } from './slowRefsDelete';
import { syncRefsCountForPoints } from '../../core/refsHighlightSync';
import { ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import { isRecord } from '../../core/isRecord';
import { showToast } from '../../core/toast';

const MODULE_ID = 'inventoryCleanup';

const DISCOVER_URL_PATTERN = /\/api\/discover(\?|$)/;
const DISCOVER_PENDING_TIMEOUT_MS = 1000;
const DEBUG_INV_KEY = 'svp_debug_inv';

let cleanupInProgress = false;
let unknownVersionToastShown = false;
let unsupportedVersionToastShown = false;
let protectionBlockToastShown = false;
let nativeGarbageGuardInstalled = false;
let unsubscribeVersionChange: (() => void) | null = null;
let activeCleanupMaxRemainingByGuid: Map<string, number> | null = null;
let discoverPending = false;
let discoverToken = 0;
let discoverPendingTimer: ReturnType<typeof setTimeout> | null = null;
let discoverHookEnabled = false;
let discoverFetchInstalled = false;
let originalFetchBeforePatch: typeof window.fetch | null = null;
let discoverHookFailureReported = false;
let originalSetItem: typeof Storage.prototype.setItem | null = null;
let setItemPatchTarget: 'instance' | 'prototype' | null = null;

function readDebugInvCount(): number | null {
  const match = /[#&]svp-inv=(\d+)/.exec(location.hash);
  if (match) {
    sessionStorage.setItem(DEBUG_INV_KEY, match[1]);
  }
  const stored = sessionStorage.getItem(DEBUG_INV_KEY);
  if (stored === null) return null;
  const value = parseInt(stored, 10);
  return Number.isFinite(value) ? value : null;
}

function readDomNumber(id: string): number | null {
  const element = document.getElementById(id);
  if (!element) return null;
  const value = parseInt(element.textContent, 10);
  return Number.isFinite(value) ? value : null;
}

async function runCleanup(): Promise<void> {
  if (cleanupInProgress) return;
  cleanupInProgress = true;

  try {
    await runCleanupImpl();
  } finally {
    cleanupInProgress = false;
  }
}

function showAutoCleanupVersionBlockedOnce(): void {
  if (getUnsupportedSbgVersion() !== null) {
    if (unsupportedVersionToastShown) return;
    unsupportedVersionToastShown = true;
  } else {
    if (unknownVersionToastShown) return;
    unknownVersionToastShown = true;
  }
  showToast(getAutoCleanupVersionBlockedMessage(), { type: 'error' });
}

function showKeyProtectionBlockedOnce(): void {
  if (protectionBlockToastShown) return;
  protectionBlockToastShown = true;
  showToast(getKeyDeletionProtectionBlockedMessage(), { type: 'error' });
}

function hasConfiguredAutoCleanupLimits(limits: ICleanupLimits): boolean {
  return (
    Object.values(limits.cores).some((limit) => limit !== -1) ||
    Object.values(limits.catalysers).some((limit) => limit !== -1) ||
    (limits.referencesMode === 'fast' && limits.referencesFastLimit !== -1)
  );
}

async function runCleanupImpl(): Promise<void> {
  const settings = loadCleanupSettings();

  const currentCount = readDebugInvCount() ?? readDomNumber('self-info__inv');
  const inventoryLimit = readDomNumber('self-info__inv-lim');

  if (currentCount === null || inventoryLimit === null) {
    console.warn('[SVP inventoryCleanup] Не удалось прочитать инвентарь из DOM');
    return;
  }

  if (!shouldRunCleanup(currentCount, inventoryLimit, settings.minFreeSlots)) {
    return;
  }

  const items = readInventoryCache();
  if (items.length === 0) return;

  if (!isSbgVersionVerified()) {
    if (hasConfiguredAutoCleanupLimits(settings.limits)) {
      showAutoCleanupVersionBlockedOnce();
    }
    return;
  }

  // Удержание ключей: ключи заблокированных и избранных точек (lock 0b10 или
  // favorite 0b01 поля item.f) удерживаются calculateDeletions/inventoryApi-guard'ами
  // безусловно. Дополнительная блокировка удаления ключей нужна, пока
  // пользователь не подтвердил миграцию SVP/CUI-избранных в native lock -
  // иначе автоочистка удалила бы legacy-favorited ключи, которые ещё не
  // помечены замочком в игре.
  //
  // Подтверждение - флаг isLockMigrationDone, выставляемый при success
  // миграции в locked (в migrationUi.runFlow) или ретроактивно для
  // существующих пользователей (inferAndPersistLockMigrationDone в init).
  // Когда флаг выставлен, legacy-список становится архивом: удержание берёт
  // на себя нативный lock, наш блок не нужен.
  //
  // Когда флаг НЕ выставлен:
  // - модуль миграции отключён пользователем - блок снимаем, его выбор;
  // - модуль активен, snapshot не готов (init ещё крутит loadFavorites или
  //   loadFavorites упал) - блок ставим, мы не знаем содержимое legacy и не
  //   рискуем удалять ключи вслепую;
  // - модуль активен, snapshot готов, legacy непустой - блок ставим, есть что
  //   мигрировать;
  // - модуль активен, snapshot готов, legacy пустой - блок снимаем, нечего
  //   удерживать.
  const blockReferences = isReferenceMassDeleteBlockedByLegacyMigration();
  const limitsForRun: ICleanupLimits = blockReferences
    ? { ...settings.limits, referencesMode: 'off' }
    : settings.limits;
  if (
    limitsForRun.referencesMode === 'fast' &&
    limitsForRun.referencesFastLimit !== -1 &&
    isReferenceProtectionBlocked(items)
  ) {
    showKeyProtectionBlockedOnce();
  }
  const deletions = calculateDeletions(items, limitsForRun);
  if (deletions.length === 0) return;

  const totalAmount = deletions.reduce((sum, entry) => sum + entry.amount, 0);
  console.log(
    `[SVP inventoryCleanup] Удалить ${totalAmount} предметов` +
      ` (инвентарь: ${currentCount}/${inventoryLimit})`,
    deletions,
  );

  const appliedMaxRemainingByGuid = new Map<string, number>();
  const confirmedDeletions: IDeletionEntry[] = [];
  activeCleanupMaxRemainingByGuid = appliedMaxRemainingByGuid;

  const referencePointLimit =
    limitsForRun.referencesMode === 'fast' && limitsForRun.referencesFastLimit >= 0
      ? limitsForRun.referencesFastLimit
      : undefined;

  try {
    /*
     * Обновляем кэш и UI по мере удаления каждой группы: при сбое следующего
     * DELETE уже удалённые предметы не останутся в локальном кэше.
     */
    await deleteInventoryItems(deletions, {
      referencePointLimit,
      onGroupDeleted: (deletedGroup, total) => {
        confirmedDeletions.push(...deletedGroup);
        if (total >= 0) {
          updateDomInventoryCount(total);
        }
        updateInventoryCache(deletedGroup, appliedMaxRemainingByGuid);
        const referencePointGuids = collectRefPointGuids(deletedGroup);
        if (referencePointGuids.length > 0) {
          updatePointRefCount();
          /*
           * После удаления ключей highlight['7'] на feature остаётся устаревшим
           * (как и после discover - см. refsLayerSync).
           */
          void syncRefsCountForPoints(referencePointGuids);
        }
      },
    });
    if (confirmedDeletions.length > 0) {
      const confirmedAmount = confirmedDeletions.reduce((sum, entry) => sum + entry.amount, 0);
      showToast(`Очистка (${confirmedAmount}): ${formatDeletionSummary(confirmedDeletions)}`);
    }
  } catch (error) {
    if (error instanceof InventoryDeletionBlockedError) {
      if (confirmedDeletions.length > 0) {
        const confirmedAmount = confirmedDeletions.reduce((sum, entry) => sum + entry.amount, 0);
        showToast(`Очистка (${confirmedAmount}): ${formatDeletionSummary(confirmedDeletions)}`);
      }
      if (error.reason === 'protection') {
        showKeyProtectionBlockedOnce();
      } else {
        showAutoCleanupVersionBlockedOnce();
      }
      return;
    }
    const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
    console.error('[SVP inventoryCleanup] Ошибка удаления:', message);
    if (confirmedDeletions.length > 0) {
      const confirmedAmount = confirmedDeletions.reduce((sum, entry) => sum + entry.amount, 0);
      const confirmedSummary = formatDeletionSummary(confirmedDeletions);
      showToast(`Частичная очистка (${confirmedAmount}): ${confirmedSummary}. Ошибка: ${message}`, {
        type: 'error',
      });
    } else {
      showToast(`Ошибка очистки: ${message}`, { type: 'error' });
    }
  } finally {
    activeCleanupMaxRemainingByGuid = null;
  }
}

function collectRefPointGuids(
  deletions: readonly { type: number; pointGuid?: string }[],
): string[] {
  const set = new Set<string>();
  for (const entry of deletions) {
    if (entry.type !== ITEM_TYPE_REFERENCE) continue;
    if (typeof entry.pointGuid !== 'string') continue;
    set.add(entry.pointGuid);
  }
  return Array.from(set);
}

function extractUrl(input: RequestInfo | URL): string | null {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return typeof input.url === 'string' ? input.url : null;
}

function extractMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  if (typeof init?.method === 'string') return init.method.toUpperCase();
  if (typeof input !== 'string' && !(input instanceof URL) && typeof input.method === 'string') {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function isDiscoverPostRequest(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const url = extractUrl(input);
  if (url === null || !DISCOVER_URL_PATTERN.test(url)) return false;
  return extractMethod(input, init) === 'POST';
}

function reportDiscoverHookFailure(error: unknown): void {
  if (discoverHookFailureReported) return;
  discoverHookFailureReported = true;
  console.error(`[SVP ${MODULE_ID}] ошибка обработки ответа discover:`, error);
}

function clearDiscoverPendingTimer(): void {
  if (discoverPendingTimer !== null) {
    clearTimeout(discoverPendingTimer);
    discoverPendingTimer = null;
  }
}

function cancelDiscoverPending(expectedToken?: number): void {
  if (expectedToken !== undefined && discoverToken !== expectedToken) return;
  discoverPending = false;
  clearDiscoverPendingTimer();
}

function scheduleDiscoverPendingTimeout(token: number): void {
  if (!discoverPending || discoverToken !== token) return;
  clearDiscoverPendingTimer();
  discoverPendingTimer = setTimeout(() => {
    cancelDiscoverPending(token);
  }, DISCOVER_PENDING_TIMEOUT_MS);
}

function armDiscoverPending(startTimeoutImmediately: boolean): number {
  clearDiscoverPendingTimer();
  discoverToken++;
  const token = discoverToken;
  discoverPending = true;
  if (startTimeoutImmediately) {
    scheduleDiscoverPendingTimeout(token);
  }
  return token;
}

function handleDiscoverResponse(response: Response): void {
  if (!discoverHookEnabled) return;
  try {
    if (!response.ok) return;
    /*
     * Клонируем ответ до взведения discoverPending: если clone() бросит,
     * ожидание не останется взведённым. При наличии clone() страховочный таймер
     * стартует только после завершения чтения тела, чтобы медленная доставка
     * ответа по сети не сбрасывала ожидание до doDiscovery.
     */
    const cloned = typeof response.clone === 'function' ? response.clone() : null;
    const token = armDiscoverPending(cloned === null);
    if (cloned !== null) {
      void cloned.json().then(
        (payload: unknown) => {
          if (!isRecord(payload) || Boolean(payload.error)) {
            cancelDiscoverPending(token);
            return;
          }
          scheduleDiscoverPendingTimeout(token);
        },
        () => {
          cancelDiscoverPending(token);
        },
      );
    }
  } catch (error) {
    reportDiscoverHookFailure(error);
  }
}

/**
 * Ставит перехватчик window.fetch один раз за жизнь страницы: полное снятие на
 * disable выкинуло бы из цепочки обёртки других модулей, установленные позже.
 * Переключение активности идёт через discoverHookEnabled.
 */
function installDiscoverFetchHook(): void {
  if (discoverFetchInstalled) return;
  discoverFetchInstalled = true;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- The wrapper forwards this explicitly with apply below.
  const originalFetch = window.fetch;
  originalFetchBeforePatch = originalFetch;
  window.fetch = function patchedFetch(
    this: typeof window,
    ...args: Parameters<typeof window.fetch>
  ): Promise<Response> {
    const responsePromise = originalFetch.apply(this, args);
    if (!discoverHookEnabled) return responsePromise;
    try {
      if (!isDiscoverPostRequest(args[0], args[1])) return responsePromise;
      void responsePromise.then(handleDiscoverResponse, () => {
        // Сетевой сбой: игре уже сообщено через rejection основного промиса.
      });
    } catch (error) {
      reportDiscoverHookFailure(error);
    }
    return responsePromise;
  };
}

/** Сбрасывает перехватчик window.fetch между тестами. */
export function uninstallDiscoverFetchHookForTest(): void {
  unknownVersionToastShown = false;
  unsupportedVersionToastShown = false;
  protectionBlockToastShown = false;
  unsubscribeVersionChange?.();
  unsubscribeVersionChange = null;
  nativeGarbageGuardInstalled = false;
  if (!discoverFetchInstalled) return;
  if (originalFetchBeforePatch) window.fetch = originalFetchBeforePatch;
  originalFetchBeforePatch = null;
  discoverFetchInstalled = false;
  discoverHookEnabled = false;
  discoverHookFailureReported = false;
  activeCleanupMaxRemainingByGuid = null;
  discoverToken++;
  cancelDiscoverPending();
}

function installSetItemInterceptor(): void {
  // Идемпотентность: если wrapper уже установлен (originalSetItem заполнен),
  // повторный enable() без disable() обернул бы wrapper в новый wrapper,
  // искажая цепочку восстановления в disable(). Это бы повредило localStorage
  // при последующем disable — восстанавливался бы предыдущий wrapper, а не нативная функция.
  if (originalSetItem !== null) return;

  // eslint-disable-next-line @typescript-eslint/unbound-method
  const nativeSetItem = localStorage.setItem;
  originalSetItem = nativeSetItem;

  const wrapper = function (key: string, value: string): void {
    nativeSetItem.call(localStorage, key, value);
    // Собственная запись updateInventoryCache не должна гасить ожидание записи игры.
    if (key !== INVENTORY_CACHE_KEY || isInternalInventoryCacheWrite()) return;
    if (discoverPending) {
      // Новый лут от параллельного discover может законно увеличить item.a выше прошлого остатка.
      activeCleanupMaxRemainingByGuid?.clear();
      cancelDiscoverPending();
      /*
       * Запускаем очистку в следующей микротаске, чтобы игра завершила
       * обработку ответа discover (обновление DOM-счётчика и т.д.).
       */
      void Promise.resolve().then(() => {
        if (!discoverHookEnabled) return;
        void runCleanup();
      });
      return;
    }
    if (activeCleanupMaxRemainingByGuid !== null && activeCleanupMaxRemainingByGuid.size > 0) {
      /*
       * Сразу зажимаем запоздавший снимок параллельного запроса игры (POST /api/marks
       * из карточки точки, POST /api/attack2), чтобы откат не остался в кэше при сбое
       * следующей группы DELETE и не исказил базу для следующего doDiscovery.
       */
      updateInventoryCache([], activeCleanupMaxRemainingByGuid);
    }
  };

  // В некоторых WebView (Android 16+ / Chrome 146+) localStorage.setItem —
  // собственное свойство объекта, а не унаследованное от Storage.prototype.
  // Патч прототипа в этом случае не перехватывает вызовы localStorage.setItem().
  // Пробуем патчить localStorage напрямую; если среда не позволяет (jsdom),
  // откатываемся на прототип.
  localStorage.setItem = wrapper;
  if (localStorage.setItem === wrapper) {
    setItemPatchTarget = 'instance';
  } else {
    Storage.prototype.setItem = wrapper;
    setItemPatchTarget = 'prototype';
  }
}

function uninstallSetItemInterceptor(): void {
  if (originalSetItem && setItemPatchTarget) {
    if (setItemPatchTarget === 'instance') {
      localStorage.setItem = originalSetItem;
    } else {
      Storage.prototype.setItem = originalSetItem;
    }
    originalSetItem = null;
    setItemPatchTarget = null;
  }
}

function syncNativeGarbageGuard(): void {
  if (!discoverHookEnabled) return;
  if (isSbgVersionVerified()) {
    if (!nativeGarbageGuardInstalled) {
      nativeGarbageGuardInstalled = true;
      installNativeGarbageGuard();
    }
    return;
  }
  if (nativeGarbageGuardInstalled) {
    nativeGarbageGuardInstalled = false;
    uninstallNativeGarbageGuard();
  }
}

export const inventoryCleanup: IFeatureModule = {
  id: MODULE_ID,
  name: {
    en: 'Inventory auto-cleanup',
    ru: 'Автоочистка инвентаря',
  },
  description: {
    en: 'Automatically removes excess items when discovering points. Does not remove favorited or locked keys',
    ru: 'Автоматически удаляет лишние предметы при изучении точек. Не удаляет избранные и заблокированные ключи',
  },
  defaultEnabled: true,
  category: 'feature',

  init() {},

  enable() {
    installDiscoverFetchHook();
    discoverHookEnabled = true;
    discoverHookFailureReported = false;
    installSetItemInterceptor();
    initCleanupSettingsUi();
    installSlowRefsDelete();
    unsubscribeVersionChange?.();
    unsubscribeVersionChange = onSbgVersionChange(() => {
      if (isSbgVersionVerified()) {
        unknownVersionToastShown = false;
      }
      syncNativeGarbageGuard();
    });
    syncNativeGarbageGuard();
  },

  disable() {
    discoverHookEnabled = false;
    discoverToken++;
    cancelDiscoverPending();
    unsubscribeVersionChange?.();
    unsubscribeVersionChange = null;
    nativeGarbageGuardInstalled = false;
    uninstallSetItemInterceptor();
    destroyCleanupSettingsUi();
    uninstallSlowRefsDelete();
    uninstallNativeGarbageGuard();
  },
};
