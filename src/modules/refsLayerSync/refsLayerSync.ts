import { isRecord } from '../../core/isRecord';
import type { IFeatureModule } from '../../core/moduleRegistry';
import { syncRefsCountForPoints } from '../../core/refsHighlightSync';

const MODULE_ID = 'refsLayerSync';
const DISCOVER_URL_PATTERN = /\/api\/discover(\?|$)/;

interface IDiscoverResponse {
  readonly ok: boolean;
  clone?: () => Response;
}

let discoverHookEnabled = false;
let discoverFetchInstalled = false;
let originalFetchBeforePatch: typeof window.fetch | null = null;
let syncFailureReported = false;
let hookGeneration = 0;
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

/**
 * Логирует отказ синхронизации один раз за включение модуля, чтобы частые
 * discover не вытесняли записи из core/errorLog.
 */
function reportSyncFailure(error: unknown): void {
  if (syncFailureReported) return;
  syncFailureReported = true;
  console.error(`[SVP ${MODULE_ID}] счётчик ключей после discover не обновлён:`, error);
}

function isActiveGeneration(generation: number): boolean {
  return discoverHookEnabled && generation === hookGeneration;
}

function clearPendingTimers(): void {
  for (const timerId of pendingTimers) {
    clearTimeout(timerId);
  }
  pendingTimers.clear();
}

/**
 * Извлекает guid целевой точки из RequestInit body. /api/discover - POST
 * с JSON-payload `{position, guid, wish}` (refs/game/script.js:797-801).
 */
function extractDiscoverGuidFromInit(init: RequestInit | undefined): string | null {
  const body = init?.body;
  if (typeof body !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && typeof parsed.guid === 'string') {
      return parsed.guid;
    }
  } catch {
    // Невалидный JSON не относится к контракту /api/discover.
  }
  return null;
}

function extractUrl(input: RequestInfo | URL): string | null {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  // Страховка для неполных моков Request без поля url.
  return typeof input.url === 'string' ? input.url : null;
}

/**
 * Возвращает HTTP-метод в верхнем регистре: игра отправляет запросы строчным
 * `'post'` в apiSend (refs/game/script.js:4438).
 */
function extractMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  if (typeof init?.method === 'string') return init.method.toUpperCase();
  if (typeof input !== 'string' && !(input instanceof URL) && typeof input.method === 'string') {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function scheduleRefsSync(targetGuid: string, generation: number): void {
  /*
   * Переносим sync в следующую макротаску: игра обновляет inventory-cache в
   * микротаске после `await response.json()` внутри doDiscovery. Нельзя
   * перехватывать localStorage.setItem из-за конфликта с inventoryCleanup,
   * который восстанавливает оригинальный setItem на disable().
   */
  const timerId = setTimeout(() => {
    pendingTimers.delete(timerId);
    if (!isActiveGeneration(generation)) return;
    void syncRefsCountForPoints([targetGuid]).catch(reportSyncFailure);
  }, 0);
  pendingTimers.add(timerId);
}

async function handleDiscoverResponse(
  response: IDiscoverResponse,
  targetGuid: string,
  generation: number,
): Promise<void> {
  if (!isActiveGeneration(generation)) return;
  if (!response.ok) return;

  if (typeof response.clone === 'function') {
    let cloned: Response;
    try {
      cloned = response.clone();
    } catch (error) {
      reportSyncFailure(error);
      return;
    }

    let payload: unknown;
    try {
      payload = await cloned.json();
    } catch {
      return;
    }

    if (!isActiveGeneration(generation)) return;
    if (!isRecord(payload) || Boolean(payload.error)) return;
  }

  scheduleRefsSync(targetGuid, generation);
}

/**
 * Ставит monkey-patch на window.fetch один раз за жизнь страницы. Для POST
 * /api/discover дожидается чтения клона тела ответа и запускает синхронизацию
 * счётчика ключей в следующей макротаске.
 */
export function installDiscoverFetchHook(): void {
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
    try {
      if (!discoverHookEnabled) return responsePromise;
      const url = extractUrl(args[0]);
      if (!url || !DISCOVER_URL_PATTERN.test(url)) return responsePromise;
      if (extractMethod(args[0], args[1]) !== 'POST') return responsePromise;
      const targetGuid = extractDiscoverGuidFromInit(args[1]);
      if (!targetGuid) return responsePromise;
      const generation = hookGeneration;
      void responsePromise.then(
        (response) => {
          void handleDiscoverResponse(response, targetGuid, generation).catch(reportSyncFailure);
        },
        () => {
          // Сетевой сбой уже передан игре через отклонение responsePromise.
        },
      );
    } catch (error) {
      reportSyncFailure(error);
    }
    return responsePromise;
  };
}

/** Тестовый сброс глобального fetch-патча. Только для тестов. */
export function uninstallDiscoverFetchHookForTest(): void {
  if (!discoverFetchInstalled) return;
  if (originalFetchBeforePatch) window.fetch = originalFetchBeforePatch;
  originalFetchBeforePatch = null;
  discoverFetchInstalled = false;
  discoverHookEnabled = false;
  hookGeneration++;
  clearPendingTimers();
  syncFailureReported = false;
}

export const refsLayerSync: IFeatureModule = {
  id: MODULE_ID,
  name: {
    en: 'Key count label fix',
    ru: 'Фикс текста количества ключей',
  },
  description: {
    en: 'Keeps the references counter on the point map label up to date after any inventory change.',
    ru: 'Поддерживает счётчик ключей в подписи точки на карте в актуальном состоянии после любых изменений инвентаря.',
  },
  defaultEnabled: true,
  category: 'fix',

  init() {},

  enable(): void {
    installDiscoverFetchHook();
    discoverHookEnabled = true;
    syncFailureReported = false;
  },

  disable(): void {
    discoverHookEnabled = false;
    hookGeneration++;
    clearPendingTimers();
  },
};
