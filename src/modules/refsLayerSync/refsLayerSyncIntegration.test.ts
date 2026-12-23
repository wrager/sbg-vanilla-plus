import { ReadableStream } from 'node:stream/web';
import { setImmediate } from 'node:timers';
import { TextDecoder, TextEncoder } from 'node:util';
import type { IOlFeature, IOlLayer, IOlMap, IOlVectorSource, IOlView } from '../../core/olMap';

const enabledModules = new Set<string>(['refsLayerSync', 'inventoryCleanup', 'xpPopups']);

let activeMap: IOlMap | null = null;

jest.mock('../../core/olMap', () => ({
  getOlMap: (): Promise<IOlMap> => {
    if (!activeMap) return Promise.reject(new Error('Map not initialized'));
    return Promise.resolve(activeMap);
  },
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- requireActual returns any
  findLayerByName: jest.requireActual('../../core/olMap').findLayerByName,
}));

jest.mock('../../core/moduleRegistry', () => ({
  isModuleEnabledByUser: (id: string): boolean => enabledModules.has(id),
}));

jest.mock('../../core/refsDeletionMigrationGate', () => ({
  isReferenceMassDeleteBlockedByLegacyMigration: (): boolean => false,
}));

jest.mock('../../core/toast', () => ({
  showToast: jest.fn(),
}));

jest.mock('../inventoryCleanup/cleanupSettingsUi', () => ({
  initCleanupSettingsUi: jest.fn(),
  destroyCleanupSettingsUi: jest.fn(),
}));

jest.mock('../inventoryCleanup/nativeGarbageGuard', () => ({
  installNativeGarbageGuard: jest.fn(),
  uninstallNativeGarbageGuard: jest.fn(),
}));

jest.mock('../inventoryCleanup/slowRefsDelete', () => ({
  installSlowRefsDelete: jest.fn(),
  uninstallSlowRefsDelete: jest.fn(),
}));

import {
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from '../../core/gameVersion';
import { resetRefsHighlightSyncForTest } from '../../core/refsHighlightSync';
import { installSbgFlavor } from '../../core/sbgFlavor';
import { defaultCleanupSettings, saveCleanupSettings } from '../inventoryCleanup/cleanupSettings';
import {
  inventoryCleanup,
  uninstallDiscoverFetchHookForTest as uninstallCleanupFetchHookForTest,
} from '../inventoryCleanup/inventoryCleanup';
import { xpPopups, uninstallXpFetchHookForTest } from '../xpPopups/xpPopups';
import {
  refsLayerSync,
  uninstallDiscoverFetchHookForTest as uninstallRefsLayerFetchHookForTest,
} from './refsLayerSync';

interface IMockFeature extends IOlFeature {
  _props: Record<string, unknown>;
  _changedCalls: number;
  changed(): void;
  get(key: string): unknown;
}

function makeFeature(props: Record<string, unknown>): IMockFeature {
  return {
    _props: { ...props },
    _changedCalls: 0,
    getGeometry: () => ({ getCoordinates: () => [0, 0] }),
    getId: () => 'point-a',
    setId: jest.fn(),
    setStyle: jest.fn(),
    get(key: string) {
      return this._props[key];
    },
    changed() {
      this._changedCalls++;
    },
  };
}

function makeView(): IOlView {
  return {
    padding: [0, 0, 0, 0],
    getCenter: () => undefined,
    setCenter: () => undefined,
    calculateExtent: () => [0, 0, 0, 0],
    changed: () => undefined,
    getRotation: () => 0,
    setRotation: () => undefined,
    getZoom: () => 16,
  };
}

function makePointsMap(featuresById: Record<string, IOlFeature>): IOlMap {
  const map = new Map<string, IOlFeature>(Object.entries(featuresById));
  const source: IOlVectorSource = {
    getFeatures: () => Array.from(map.values()),
    addFeature: jest.fn(),
    clear: jest.fn(),
    on: jest.fn(),
    un: jest.fn(),
    getFeatureById: (id: string | number) => map.get(String(id)) ?? null,
  };
  const layer: IOlLayer = {
    get: (key: string) => (key === 'name' ? 'points' : undefined),
    getSource: () => source,
  };
  return {
    getView: () => makeView(),
    getSize: () => [800, 600],
    getLayers: () => ({ getArray: () => [layer] }),
    getInteractions: () => ({ getArray: () => [] }),
    addLayer: jest.fn(),
    removeLayer: jest.fn(),
    updateSize: jest.fn(),
  };
}

function wrapStreamAsResponse(stream: ReadableStream<Uint8Array>): Response {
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
    return wrapStreamAsResponse(secondBranch);
  });

  jest.spyOn(response, 'json').mockImplementation(async () => {
    if (bodyUsed) {
      throw new TypeError('Response body is already used');
    }
    bodyUsed = true;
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

interface IStreamingResponse {
  response: Response;
  sendJson: (payload: unknown) => void;
}

function makeStreamingJsonResponse(): IStreamingResponse {
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });

  return {
    response: wrapStreamAsResponse(stream),
    sendJson: (payload: unknown) => {
      streamController?.enqueue(encoder.encode(JSON.stringify(payload)));
      streamController?.close();
    },
  };
}

async function flushMicrotasks(steps = 32): Promise<void> {
  for (let step = 0; step < steps; step++) {
    await Promise.resolve();
  }
}

function setupGameDom(invCount: number, refCount: number): void {
  document.body.innerHTML = `
    <span id="self-info__inv">${invCount}</span>
    <span id="self-info__inv-lim">3000</span>
    <div class="info popup" data-guid="point-a">
      <span id="i-ref" data-has="1">REF ${refCount}/100</span>
    </div>
  `;
}

function seedFastCleanupSettings(referencesFastLimit = 2, minFreeSlots = 100): void {
  const settings = defaultCleanupSettings();
  settings.minFreeSlots = minFreeSlots;
  settings.limits.referencesMode = 'fast';
  settings.limits.referencesFastLimit = referencesFastLimit;
  saveCleanupSettings(settings);
}

function seedInventory(amount: number): void {
  localStorage.setItem(
    'inventory-cache',
    JSON.stringify([{ g: 'ref-item-1', t: 3, l: 'point-a', a: amount, f: null }]),
  );
}

function runGameDoDiscoveryChain(fetchPromise: Promise<Response>, nextRefAmount: number): void {
  void fetchPromise
    .catch(() => undefined)
    .then((request) => {
      if (!request) return;
      void request.json().then(() => {
        seedInventory(nextRefAmount);
        const invElement = document.getElementById('self-info__inv');
        if (invElement) invElement.textContent = String(2899 + nextRefAmount);
        const refElement = document.getElementById('i-ref');
        if (refElement) refElement.textContent = `REF ${nextRefAmount}/100`;
      });
    });
}

describe('refsLayerSync integration with inventoryCleanup and xpPopups', () => {
  let origFetch: typeof window.fetch | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
    origFetch = window.fetch;
    localStorage.clear();
    localStorage.setItem('auth', 'test-token');
    enabledModules.clear();
    enabledModules.add('refsLayerSync');
    enabledModules.add('inventoryCleanup');
    enabledModules.add('xpPopups');
    resetRefsHighlightSyncForTest();
  });

  afterEach(() => {
    void refsLayerSync.disable();
    void inventoryCleanup.disable();
    void xpPopups.disable();
    uninstallRefsLayerFetchHookForTest();
    uninstallCleanupFetchHookForTest();
    uninstallXpFetchHookForTest();
    resetRefsHighlightSyncForTest();
    resetDetectedVersionForTest();
    activeMap = null;
    if (origFetch) window.fetch = origFetch;
    localStorage.clear();
    document.body.innerHTML = '';
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('полная цепочка sbgFlavor -> xpPopups -> inventoryCleanup -> refsLayerSync -> refsHighlightSync (500ms)', async () => {
    const highlight: Record<string, unknown> = { '7': 2 };
    const feature = makeFeature({ highlight });
    activeMap = makePointsMap({ 'point-a': feature });

    setupGameDom(2900, 2);
    seedInventory(2);
    seedFastCleanupSettings(2, 100);

    const streaming = makeStreamingJsonResponse();
    let discoverCount = 0;
    let deleteCount = 0;
    const baseFetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : '';
      if (url.includes('/api/discover')) {
        discoverCount++;
        setTimeout(() => {
          streaming.sendJson({
            loot: [{ g: 'ref-item-1', t: 3, l: 'point-a', a: 1, f: null }],
            xp: { cur: 100, diff: 10 },
          });
        }, 500);
        return Promise.resolve(streaming.response);
      }
      if (url.includes('/api/inventory')) {
        deleteCount++;
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 2900 } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    window.fetch = baseFetch;

    installSbgFlavor();
    void xpPopups.enable();
    void inventoryCleanup.enable();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    runGameDoDiscoveryChain(fetchPromise, 3);

    await flushMicrotasks();
    jest.advanceTimersByTime(500);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks();

    expect(discoverCount).toBe(1);
    expect(deleteCount).toBe(1);
    expect(highlight['7']).toBe(2);
    expect(document.getElementById('i-ref')?.textContent).toBe('REF 2/100');
    expect(localStorage.getItem('inventory-cache')).toBe(
      JSON.stringify([{ g: 'ref-item-1', t: 3, l: 'point-a', a: 2, f: null }]),
    );
  });

  test('оба порядка enable/disable (cleanup -> refs и refs -> cleanup) не рвут цепочку перехвата', async () => {
    const highlight: Record<string, unknown> = { '7': 2 };
    const feature = makeFeature({ highlight });
    activeMap = makePointsMap({ 'point-a': feature });

    setupGameDom(2900, 2);
    seedInventory(2);
    seedFastCleanupSettings(2, 100);

    let discoverCalls = 0;
    let deleteCalls = 0;
    window.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : '';
      if (url.includes('/api/discover')) {
        discoverCalls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              loot: [{ g: 'ref-item-1', t: 3, l: 'point-a', a: 1, f: null }],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('/api/inventory')) {
        deleteCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 2900 } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    // Порядок 1: сначала inventoryCleanup, затем refsLayerSync; выключаем inventoryCleanup.
    void inventoryCleanup.enable();
    void refsLayerSync.enable();
    enabledModules.delete('inventoryCleanup');
    void inventoryCleanup.disable();

    const firstFetch = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    runGameDoDiscoveryChain(firstFetch, 3);
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(discoverCalls).toBe(1);
    expect(deleteCalls).toBe(0);
    expect(highlight['7']).toBe(3);

    // Сброс патчей и порядок 2: сначала refsLayerSync, затем inventoryCleanup; выключаем refsLayerSync.
    void refsLayerSync.disable();
    uninstallRefsLayerFetchHookForTest();
    uninstallCleanupFetchHookForTest();
    resetRefsHighlightSyncForTest();
    highlight['7'] = 2;
    seedInventory(2);
    enabledModules.delete('refsLayerSync');
    enabledModules.add('inventoryCleanup');

    void refsLayerSync.enable();
    void inventoryCleanup.enable();
    void refsLayerSync.disable();

    const secondFetch = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    runGameDoDiscoveryChain(secondFetch, 3);
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(discoverCalls).toBe(2);
    expect(deleteCalls).toBe(1);
    expect(highlight['7']).toBe(2);
    expect(localStorage.getItem('inventory-cache')).toBe(
      JSON.stringify([{ g: 'ref-item-1', t: 3, l: 'point-a', a: 2, f: null }]),
    );
  });

  test('disable -> enable у refsLayerSync во время потокового ответа: старый ответ не запускает sync', async () => {
    const highlight: Record<string, unknown> = { '7': 2 };
    const feature = makeFeature({ highlight });
    activeMap = makePointsMap({ 'point-a': feature });

    setupGameDom(2900, 2);
    seedInventory(2);
    seedFastCleanupSettings(2, 100);

    const streaming = makeStreamingJsonResponse();
    let deleteCalls = 0;
    window.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : '';
      if (url.includes('/api/discover')) {
        setTimeout(() => {
          streaming.sendJson({ loot: [] });
        }, 500);
        return Promise.resolve(streaming.response);
      }
      if (url.includes('/api/inventory')) {
        deleteCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 2900 } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    void inventoryCleanup.enable();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    runGameDoDiscoveryChain(fetchPromise, 3);
    await flushMicrotasks();

    // Перезапускаем только refsLayerSync до завершения ответа; cleanup остаётся активен.
    void refsLayerSync.disable();
    void refsLayerSync.enable();

    jest.advanceTimersByTime(500);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(deleteCalls).toBe(1);
    expect(localStorage.getItem('inventory-cache')).toBe(
      JSON.stringify([{ g: 'ref-item-1', t: 3, l: 'point-a', a: 2, f: null }]),
    );
    expect(highlight['7']).toBe(2);
    expect(feature._changedCalls).toBe(0);
  });

  test('disable -> enable у inventoryCleanup во время потокового ответа: cleanup не срабатывает, refsLayerSync обновляет карту', async () => {
    const highlight: Record<string, unknown> = { '7': 2 };
    const feature = makeFeature({ highlight });
    activeMap = makePointsMap({ 'point-a': feature });

    setupGameDom(2900, 2);
    seedInventory(2);
    seedFastCleanupSettings(2, 100);

    const streaming = makeStreamingJsonResponse();
    let deleteCalls = 0;
    window.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : '';
      if (url.includes('/api/discover')) {
        setTimeout(() => {
          streaming.sendJson({ loot: [] });
        }, 500);
        return Promise.resolve(streaming.response);
      }
      if (url.includes('/api/inventory')) {
        deleteCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 2900 } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    void inventoryCleanup.enable();
    void refsLayerSync.enable();

    const fetchPromise = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'point-a' }),
    });
    runGameDoDiscoveryChain(fetchPromise, 3);
    await flushMicrotasks();

    void inventoryCleanup.disable();
    void inventoryCleanup.enable();

    jest.advanceTimersByTime(500);
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks();
    jest.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(deleteCalls).toBe(0);
    expect(highlight['7']).toBe(3);
    expect(feature._changedCalls).toBe(1);
  });
});
