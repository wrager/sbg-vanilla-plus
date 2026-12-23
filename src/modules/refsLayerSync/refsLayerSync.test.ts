import { ReadableStream } from 'node:stream/web';
import { setImmediate } from 'node:timers';
import { TextDecoder, TextEncoder } from 'node:util';
import {
  refsLayerSync,
  installDiscoverFetchHook,
  uninstallDiscoverFetchHookForTest,
} from './refsLayerSync';

jest.mock('../../core/refsHighlightSync', () => ({
  syncRefsCountForPoints: jest.fn(() => Promise.resolve()),
}));

import { syncRefsCountForPoints } from '../../core/refsHighlightSync';

const mockSync = jest.mocked(syncRefsCountForPoints);

async function flushMicrotasks(steps = 16): Promise<void> {
  for (let step = 0; step < steps; step++) {
    await Promise.resolve();
  }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

interface IDeferredBody {
  response: Response;
  resolve: (value: unknown) => void;
}

function makeDeferredBodyResponse(): IDeferredBody {
  let resolveBody: (value: unknown) => void = () => undefined;
  const bodyPromise = new Promise<unknown>((resolve) => {
    resolveBody = resolve;
  });
  const response = makeJsonResponse({});
  const cloned = makeJsonResponse({});
  jest.spyOn(response, 'json').mockImplementation(() => bodyPromise.then((value) => value));
  jest.spyOn(cloned, 'json').mockImplementation(() => bodyPromise.then((value) => value));
  jest.spyOn(response, 'clone').mockReturnValue(cloned);
  return { response, resolve: resolveBody };
}

interface IStreamingBody {
  response: Response;
  enqueue: (chunk: string) => void;
  close: () => void;
}

function wrapStreamAsResponse(
  stream: ReadableStream<Uint8Array>,
  delayCloneJsonMicrotask = false,
  delayOwnJsonMicrotask = false,
): Response {
  let activeStream = stream;
  let bodyUsed = false;
  const response = new Response(null, { status: 200 });

  Object.defineProperty(response, 'bodyUsed', {
    get: () => bodyUsed,
    configurable: true,
  });

  jest.spyOn(response, 'clone').mockImplementation(() => {
    if (bodyUsed) {
      throw new TypeError('Response body is already used');
    }
    const [firstBranch, secondBranch] = activeStream.tee();
    activeStream = firstBranch;
    return wrapStreamAsResponse(secondBranch, false, delayCloneJsonMicrotask);
  });

  jest.spyOn(response, 'json').mockImplementation(async () => {
    if (bodyUsed) {
      throw new TypeError('Response body is already used');
    }
    bodyUsed = true;
    if (delayOwnJsonMicrotask) {
      await Promise.resolve();
      await Promise.resolve();
    }
    const reader = activeStream.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    const parsed: unknown = JSON.parse(text);
    return parsed;
  });

  return response;
}

function makeStreamingJsonResponse(delayCloneJsonMicrotask = false): IStreamingBody {
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });

  return {
    response: wrapStreamAsResponse(stream, delayCloneJsonMicrotask),
    enqueue: (chunk: string) => {
      streamController?.enqueue(encoder.encode(chunk));
    },
    close: () => {
      streamController?.close();
    },
  };
}

describe('refsLayerSync', () => {
  let origFetch: typeof window.fetch | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    origFetch = window.fetch;
    localStorage.clear();
    mockSync.mockReset();
    mockSync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    void refsLayerSync.disable();
    uninstallDiscoverFetchHookForTest();
    if (origFetch) window.fetch = origFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function discoverPoint(guid: string, method = 'POST'): Promise<void> {
    await window.fetch('/api/discover', {
      method,
      body: JSON.stringify({ guid }),
    });
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();
  }

  async function discoverPointAndDrainTimers(guid: string, method = 'POST'): Promise<void> {
    await discoverPoint(guid, method);
    jest.advanceTimersByTime(100);
    await flushMicrotasks();
  }

  test('happy path: POST и post /api/discover вызывают syncRefsCountForPoints после чтения тела', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const firstResponse = await window.fetch('/api/discover', {
      method: 'POST',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    // Игра должна по-прежнему суметь прочитать исходное тело ответа.
    await expect(firstResponse.json()).resolves.toEqual({ loot: [] });
    await flushMicrotasks();
    expect(mockSync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    await discoverPoint('point-b', 'post');

    expect(mockSync).toHaveBeenCalledTimes(2);
    expect(mockSync).toHaveBeenNthCalledWith(1, ['point-a']);
    expect(mockSync).toHaveBeenNthCalledWith(2, ['point-b']);
  });

  test('медленная доставка тела (500ms): sync ждёт окончания json() и видит свежий кэш', async () => {
    const deferred = makeDeferredBodyResponse();
    window.fetch = jest.fn(() => {
      setTimeout(() => {
        deferred.resolve({ loot: [] });
      }, 500);
      return Promise.resolve(deferred.response);
    });
    localStorage.setItem('inventory-cache', 'stale');

    let cacheSeenBySync: string | null = null;
    mockSync.mockImplementationOnce(() => {
      cacheSeenBySync = localStorage.getItem('inventory-cache');
      return Promise.resolve();
    });

    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ position: [0, 0], guid: 'point-a', wish: 0 }),
    });
    /*
     * Имитация цепочки apiSend -> doDiscovery (refs/game/script.js:4445-4479, 833-848):
     * fetch(...).catch(...) -> await request.json() внутри new Promise -> .catch(...)
     * в doDiscovery -> запись inventory-cache через несколько микротасок после cloned.json().
     */
    void new Promise<{ response: unknown }>((resolve) => {
      void fetchPromise
        .catch(() => undefined)
        .then((request) => {
          if (!request) return;
          void request.json().then((parsed) => {
            resolve({ response: parsed });
          });
        });
    })
      .catch(() => ({ response: null }))
      .then(({ response }) => {
        if (response) {
          localStorage.setItem('inventory-cache', 'updated');
        }
      });

    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();
    expect(mockSync).not.toHaveBeenCalled();

    jest.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(mockSync).not.toHaveBeenCalled();

    // На t = 500ms тело ответа завершается, игра обновляет кэш, а sync ждёт макротаску.
    jest.advanceTimersByTime(100);
    await flushMicrotasks();
    expect(localStorage.getItem('inventory-cache')).toBe('updated');
    expect(mockSync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledWith(['point-a']);
    expect(cacheSeenBySync).toBe('updated');
  });

  test('потоковый ответ (500ms), клон завершается раньше оригинала по микротаскам: sync видит 3 ключа', async () => {
    const streaming = makeStreamingJsonResponse();
    const fetchSpy = jest.fn(() => {
      setTimeout(() => {
        streaming.enqueue('{"loot":[{"g":"ref-1",');
        streaming.enqueue('"t":3,"l":"point-a","a":1}]}');
        streaming.close();
      }, 500);
      return Promise.resolve(streaming.response);
    });
    window.fetch = fetchSpy;
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 2 }]),
    );

    let cacheSeenBySync: string | null = null;
    mockSync.mockImplementationOnce(() => {
      cacheSeenBySync = localStorage.getItem('inventory-cache');
      return Promise.resolve();
    });

    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });

    // Дополнительная микротаска перед request.json() гарантирует, что cloned.json() завершится раньше.
    void fetchPromise
      .then((response) => response.json())
      .then(() => {
        localStorage.setItem(
          'inventory-cache',
          JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 3 }]),
        );
      });

    await flushMicrotasks(32);
    jest.advanceTimersByTime(500);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks(32);

    expect(mockSync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    await flushMicrotasks(32);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledWith(['point-a']);
    expect(cacheSeenBySync).toBe(JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 3 }]));
  });

  test('потоковый ответ (500ms), оригинал завершается раньше клона по микротаскам: sync видит 3 ключа', async () => {
    const streaming = makeStreamingJsonResponse(true);
    const fetchSpy = jest.fn(() => {
      setTimeout(() => {
        streaming.enqueue('{"loot":[{"g":"ref-1","t":3,"l":"point-a","a":1}]}');
        streaming.close();
      }, 500);
      return Promise.resolve(streaming.response);
    });
    window.fetch = fetchSpy;
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 2 }]),
    );

    let cacheSeenBySync: string | null = null;
    mockSync.mockImplementationOnce(() => {
      cacheSeenBySync = localStorage.getItem('inventory-cache');
      return Promise.resolve();
    });

    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });

    void fetchPromise
      .then((response) => response.json())
      .then(() => {
        localStorage.setItem(
          'inventory-cache',
          JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 3 }]),
        );
      });

    await flushMicrotasks(32);
    jest.advanceTimersByTime(500);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks(32);

    expect(mockSync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    await flushMicrotasks(32);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledWith(['point-a']);
    expect(cacheSeenBySync).toBe(JSON.stringify([{ g: 'ref-1', t: 3, l: 'point-a', a: 3 }]));
  });

  test('HTTP 200 с полем error в теле - sync не вызывается', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ error: 'Cooldown' })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPointAndDrainTimers('point-a');

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('HTTP 200 с не-JSON телом - sync не вызывается', async () => {
    window.fetch = jest.fn(() =>
      Promise.resolve(new Response('<html>gateway error</html>', { status: 200 })),
    );
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPointAndDrainTimers('point-a');

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('HTTP 200 с JSON null - sync не вызывается', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse(null)));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPointAndDrainTimers('point-a');

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('не-POST запросы к /api/discover (GET, get и отсутствие method) игнорируются даже с guid в body', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPointAndDrainTimers('point-a', 'GET');
    await discoverPointAndDrainTimers('point-b', 'get');
    await window.fetch('/api/discover', { body: JSON.stringify({ guid: 'point-c' }) });
    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('после disable новый POST /api/discover уходит по fast-path без clone() и без sync', async () => {
    const response = makeJsonResponse({ loot: [] });
    const cloneSpy = jest.spyOn(response, 'clone');
    window.fetch = jest.fn(() => Promise.resolve(response));
    installDiscoverFetchHook();
    void refsLayerSync.enable();
    void refsLayerSync.disable();

    await discoverPointAndDrainTimers('point-a');

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  test('disable во время ожидания cloned.json(): старый discover не вызывает sync', async () => {
    const deferred = makeDeferredBodyResponse();
    window.fetch = jest.fn(() => Promise.resolve(deferred.response));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    await flushMicrotasks();

    void refsLayerSync.disable();
    deferred.resolve({ loot: [] });
    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('disable -> enable до завершения старого cloned.json(): старый discover не вызывает sync', async () => {
    const deferred = makeDeferredBodyResponse();
    window.fetch = jest.fn(() => Promise.resolve(deferred.response));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'stale-point' }),
    });
    await flushMicrotasks();

    void refsLayerSync.disable();
    void refsLayerSync.enable();
    deferred.resolve({ loot: [] });
    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('disable между cloned.json() и тиком setTimeout(0): таймер отменён, sync не вызывается', async () => {
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    await flushMicrotasks();

    void refsLayerSync.disable();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('disable между fetch resolve и then-цепочкой: sync не запланирован', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'POST',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    void refsLayerSync.disable();
    await fetchPromise;
    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('невалидный input у постороннего fetch не логирует ошибку модуля и не выжигает лимит лога', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const foreignResponse = makeJsonResponse({});
    const brokenDiscoverResponse = makeJsonResponse({ loot: [] });
    jest.spyOn(brokenDiscoverResponse, 'clone').mockImplementation(() => {
      throw new Error('clone failed');
    });
    window.fetch = jest
      .fn()
      .mockResolvedValueOnce(foreignResponse)
      .mockResolvedValueOnce(brokenDiscoverResponse);
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    const rawCall: unknown = Reflect.apply(window.fetch, window, [null]);
    await expect(Promise.resolve(rawCall)).resolves.toBe(foreignResponse);
    await flushMicrotasks();
    jest.advanceTimersByTime(100);
    await flushMicrotasks();

    expect(consoleError).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();

    // Реальная ошибка на последующем discover по-прежнему должна попасть в лог.
    await discoverPoint('point-a');
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('[SVP refsLayerSync]'),
      expect.any(Error),
    );
  });

  test('синхронная ошибка response.clone() логируется один раз за включение и не ломает последующие вызовы', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const brokenFirst = makeJsonResponse({ loot: [] });
    jest.spyOn(brokenFirst, 'clone').mockImplementation(() => {
      throw new Error('clone failed 1');
    });
    const brokenSecond = makeJsonResponse({ loot: [] });
    jest.spyOn(brokenSecond, 'clone').mockImplementation(() => {
      throw new Error('clone failed 2');
    });
    const healthyThird = makeJsonResponse({ loot: [] });

    window.fetch = jest
      .fn()
      .mockResolvedValueOnce(brokenFirst)
      .mockResolvedValueOnce(brokenSecond)
      .mockResolvedValueOnce(healthyThird);
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPoint('point-a');
    expect(mockSync).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('[SVP refsLayerSync]'),
      expect.any(Error),
    );

    await discoverPoint('point-b');
    expect(mockSync).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);

    await discoverPoint('point-c');
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledWith(['point-c']);
  });

  test('отказ sync логируется один раз и не отключает перехват', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockSync.mockRejectedValueOnce(new Error('game changed'));
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPoint('point-a');
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('[SVP refsLayerSync]'),
      expect.any(Error),
    );

    mockSync.mockRejectedValueOnce(new Error('game changed'));
    await discoverPoint('point-b');
    expect(mockSync).toHaveBeenCalledTimes(2);
    expect(mockSync).toHaveBeenLastCalledWith(['point-b']);
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  test('повторное включение модуля снова разрешает запись об отказе', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockSync.mockRejectedValueOnce(new Error('game changed'));
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPoint('point-a');
    expect(consoleError).toHaveBeenCalledTimes(1);

    void refsLayerSync.disable();
    void refsLayerSync.enable();
    mockSync.mockRejectedValueOnce(new Error('game changed'));

    await discoverPoint('point-b');
    expect(consoleError).toHaveBeenCalledTimes(2);
  });

  test('ответ без response.clone сразу планирует sync в макротаске', async () => {
    const minimalResponse = new Response(null, { status: 200 });
    Object.defineProperty(minimalResponse, 'clone', { value: undefined });
    window.fetch = jest.fn(() => Promise.resolve(minimalResponse));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPoint('point-a');

    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync).toHaveBeenCalledWith(['point-a']);
  });

  test('игнорирует не-/api/discover URL', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await window.fetch('/api/inview', {
      method: 'POST',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('discover без guid в body - sync не вызывается', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] })));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await window.fetch('/api/discover', { method: 'POST', body: JSON.stringify({}) });
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('discover с не-200 response - sync не вызывается', async () => {
    window.fetch = jest.fn(() => Promise.resolve(makeJsonResponse({ loot: [] }, 500)));
    installDiscoverFetchHook();
    void refsLayerSync.enable();

    await discoverPoint('point-a');

    expect(mockSync).not.toHaveBeenCalled();
  });

  test('init не ставит fetch-patch (lazy install)', () => {
    const fetchBefore = window.fetch;
    void refsLayerSync.init();
    expect(window.fetch).toBe(fetchBefore);
  });

  test('первый enable ставит fetch-patch (lazy install)', () => {
    const fetchBefore = window.fetch;
    void refsLayerSync.enable();
    expect(window.fetch).not.toBe(fetchBefore);
  });

  test('metadata: id, category=fix, defaultEnabled=true, локализованные имя/описание', () => {
    expect(refsLayerSync.id).toBe('refsLayerSync');
    expect(refsLayerSync.category).toBe('fix');
    expect(refsLayerSync.defaultEnabled).toBe(true);
    expect(refsLayerSync.name.ru).toBeTruthy();
    expect(refsLayerSync.name.en).toBeTruthy();
    expect(refsLayerSync.description.ru).toBeTruthy();
    expect(refsLayerSync.description.en).toBeTruthy();
  });
});
