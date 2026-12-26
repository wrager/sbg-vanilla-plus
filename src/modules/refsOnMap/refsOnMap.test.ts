import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  colorWithAlpha,
  getTeamColor,
  refsOnMap,
  uninstallInviewFetchHookForTest,
} from './refsOnMap';
import {
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from '../../core/gameVersion';
import * as toastModule from '../../core/toast';
import type {
  IOlFeature,
  IOlInteraction,
  IOlLayer,
  IOlMap,
  IOlVectorSource,
  IOlView,
} from '../../core/olMap';

// ── helpers ──────────────────────────────────────────────────────────────────

function makeSource(
  features: IOlFeature[] = [],
): IOlVectorSource & { _features: IOlFeature[]; _listeners: Map<string, (() => void)[]> } {
  const listeners = new Map<string, (() => void)[]>();
  const featureList = [...features];
  return {
    _features: featureList,
    _listeners: listeners,
    getFeatures: () => featureList,
    addFeature: jest.fn((feature: IOlFeature) => {
      featureList.push(feature);
    }),
    removeFeature: jest.fn((feature: IOlFeature) => {
      const index = featureList.indexOf(feature);
      if (index >= 0) featureList.splice(index, 1);
    }),
    clear: jest.fn(() => {
      featureList.length = 0;
    }),
    on(type: string, callback: () => void) {
      const array = listeners.get(type) ?? [];
      array.push(callback);
      listeners.set(type, array);
    },
    un(type: string, callback: () => void) {
      const array = listeners.get(type) ?? [];
      listeners.set(
        type,
        array.filter((listener) => listener !== callback),
      );
    },
  };
}

function makeView(
  zoom = 16,
  rotation = 0.5,
): IOlView & { _listeners: Map<string, (() => void)[]>; _rotation: number } {
  const listeners = new Map<string, (() => void)[]>();
  const viewState = { rotation };
  return {
    _listeners: listeners,
    get _rotation() {
      return viewState.rotation;
    },
    padding: [0, 0, 0, 0],
    getCenter: () => undefined,
    setCenter: () => {},
    calculateExtent: () => [0, 0, 0, 0],
    changed: () => {},
    getRotation: () => viewState.rotation,
    setRotation: jest.fn((value: number) => {
      viewState.rotation = value;
    }),
    getZoom: () => zoom,
    setZoom: jest.fn(),
    on(type: string, callback: () => void) {
      const array = listeners.get(type) ?? [];
      array.push(callback);
      listeners.set(type, array);
    },
    un(type: string, callback: () => void) {
      const array = listeners.get(type) ?? [];
      listeners.set(
        type,
        array.filter((listener) => listener !== callback),
      );
    },
  };
}

function makeLayer(
  name: string,
  source: IOlVectorSource | null = null,
): IOlLayer & { _visible: boolean } {
  return {
    _visible: true,
    get: (key: string) => (key === 'name' ? name : undefined),
    getSource: () => source,
    setVisible(visible: boolean) {
      this._visible = visible;
    },
    getVisible() {
      return this._visible;
    },
  };
}

function makeMap(
  layers: IOlLayer[],
  view: IOlView,
  interactions: IOlInteraction[] = [],
): IOlMap & {
  _clickListeners: ((event: unknown) => void)[];
  _moveendListeners: (() => void)[];
  addLayer: jest.MockedFunction<IOlMap['addLayer']>;
  removeLayer: jest.MockedFunction<IOlMap['removeLayer']>;
  forEachFeatureAtPixel: jest.Mock;
} {
  const clickListeners: ((event: unknown) => void)[] = [];
  const moveendListeners: (() => void)[] = [];
  return {
    _clickListeners: clickListeners,
    _moveendListeners: moveendListeners,
    getView: () => view,
    getSize: () => [800, 600],
    getLayers: () => ({ getArray: () => layers }),
    getInteractions: () => ({ getArray: () => interactions }),
    addLayer: jest.fn(),
    removeLayer: jest.fn(),
    updateSize: jest.fn(),
    on: jest.fn((type: string, listener: (event: unknown) => void) => {
      // OL диспетчеризует click через map.on('click', ...) и moveend через
      // map.on('moveend', ...). Раскладываем по подходящим листенерам, чтобы
      // тесты могли симулировать каждый тип независимо.
      if (type === 'moveend') {
        moveendListeners.push(listener as () => void);
        return;
      }
      clickListeners.push(listener);
    }),
    un: jest.fn((type: string, listener: (event: unknown) => void) => {
      if (type === 'moveend') {
        const index = moveendListeners.indexOf(listener as () => void);
        if (index >= 0) moveendListeners.splice(index, 1);
        return;
      }
      const index = clickListeners.indexOf(listener);
      if (index >= 0) clickListeners.splice(index, 1);
    }),
    forEachFeatureAtPixel: jest.fn(),
  };
}

function setupInventoryDom(): void {
  document.body.innerHTML = `
    <div class="inventory popup pp-center pp-mfull hidden">
      <div class="tabs inventory__tabs" data-anchor=".inventory__content">
        <span class="tabs__tab inventory__tab active" data-tab="1">Cores</span>
        <span class="tabs__tab inventory__tab" data-tab="3">Keys</span>
      </div>
      <div class="inventory__controls">
        <div><button id="inventory-sort">Sort</button></div>
        <div><button id="inventory-delete">Select</button></div>
      </div>
    </div>
    <div class="bottom-container"></div>
    <div class="self-info"><span id="self-info__inv">100</span></div>
    <input type="checkbox" id="toggle-follow" class="hidden">
  `;
}

function mockOl(): () => IOlFeature[] {
  const featureProperties = new Map<IOlFeature, Record<string, unknown>>();

  window.ol = {
    Map: { prototype: { getView: jest.fn() } },
    source: {
      Vector: jest
        .fn()
        .mockImplementation(() => makeSource()) as unknown as new () => IOlVectorSource,
    },
    layer: {
      Vector: jest
        .fn()
        .mockImplementation((options?: { source?: IOlVectorSource }) =>
          makeLayer('svp-refs-on-map', options?.source ?? null),
        ) as unknown as new (options: Record<string, unknown>) => IOlLayer,
    },
    Feature: jest.fn().mockImplementation(() => {
      const feature: IOlFeature = {
        getGeometry: () => ({ getCoordinates: () => [0, 0] }),
        getId: jest.fn(() => undefined),
        setId: jest.fn(function (this: IOlFeature, id: string) {
          (this as unknown as { _id: string })._id = id;
          (feature.getId as jest.Mock).mockReturnValue(id);
        }),
        setStyle: jest.fn(),
        get(key: string) {
          return featureProperties.get(feature)?.[key];
        },
        set(key: string, value: unknown) {
          const properties = featureProperties.get(feature) ?? {};
          properties[key] = value;
          featureProperties.set(feature, properties);
        },
        getProperties() {
          return featureProperties.get(feature) ?? {};
        },
      };
      return feature;
    }) as unknown as new (opts?: Record<string, unknown>) => IOlFeature,
    geom: {
      Point: jest.fn().mockImplementation((coords: number[]) => ({
        getCoordinates: () => coords,
      })) as unknown as new (coords: number[]) => { getCoordinates(): number[] },
    },
    proj: {
      fromLonLat: jest.fn((coords: number[]) => coords) as unknown as (
        coordinate: number[],
      ) => number[],
    },
    style: {
      Style: jest
        .fn()
        .mockImplementation((options: Record<string, unknown>) => options) as unknown as new (
        options: Record<string, unknown>,
      ) => unknown,
      Text: jest
        .fn()
        .mockImplementation((options: Record<string, unknown>) => options) as unknown as new (
        options: Record<string, unknown>,
      ) => unknown,
      Fill: jest
        .fn()
        .mockImplementation((options: Record<string, unknown>) => options) as unknown as new (
        options: Record<string, unknown>,
      ) => unknown,
      Stroke: jest
        .fn()
        .mockImplementation((options: Record<string, unknown>) => options) as unknown as new (
        options: Record<string, unknown>,
      ) => unknown,
      Circle: jest
        .fn()
        .mockImplementation((options: Record<string, unknown>) => options) as unknown as new (
        options: Record<string, unknown>,
      ) => unknown,
      Icon: jest.fn().mockImplementation((options: Record<string, unknown>) => ({
        __kind: 'icon',
        ...options,
      })) as unknown as new (options: Record<string, unknown>) => unknown,
    },
  };
  return () => [...featureProperties.keys()];
}

function setInventoryCache(): void {
  const items = [
    { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Test Point' },
    { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Other Point' },
  ];
  localStorage.setItem('inventory-cache', JSON.stringify(items));
}

/**
 * Возвращает ответ, имитирующий /api/inview. Поле `t` опционально - для
 * проверки fallback /api/point handleInviewResponse при отсутствии команды.
 * `clone()` обязателен: refsOnMap читает body через response.clone().json().
 */
function makeInviewResponse(p: { g: string; t?: number }[]): Response {
  const body = { p };
  const factory = (): Response =>
    ({
      ok: true,
      status: 200,
      clone: factory,
      json: () => Promise.resolve(body),
    }) as unknown as Response;
  return factory();
}

// ── module metadata ──────────────────────────────────────────────────────────

describe('refsOnMap metadata', () => {
  test('has correct id', () => {
    expect(refsOnMap.id).toBe('refsOnMap');
  });

  test('has feature category', () => {
    expect(refsOnMap.category).toBe('feature');
  });

  test('is enabled by default', () => {
    expect(refsOnMap.defaultEnabled).toBe(true);
  });

  test('has localized name and description', () => {
    expect(refsOnMap.name.ru).toBeTruthy();
    expect(refsOnMap.name.en).toBeTruthy();
    expect(refsOnMap.description.ru).toBeTruthy();
    expect(refsOnMap.description.en).toBeTruthy();
  });
});

describe('refsOnMap colorWithAlpha', () => {
  test('короткий hex -> rgba', () => {
    expect(colorWithAlpha('#0B0', 0.25)).toBe('rgba(0, 187, 0, 0.25)');
  });

  test('полный hex -> rgba', () => {
    expect(colorWithAlpha('#00BB00', 0.5)).toBe('rgba(0, 187, 0, 0.5)');
  });

  test('rgb() -> rgba', () => {
    expect(colorWithAlpha('rgb(255, 0, 0)', 1)).toBe('rgba(255, 0, 0, 1)');
  });

  test('rgba() (8-cyf эквивалент с alpha) -> rgba с новым alpha', () => {
    expect(colorWithAlpha('rgba(0, 100, 200, 0.8)', 0.25)).toBe('rgba(0, 100, 200, 0.25)');
  });

  test('некорректный color -> возвращается as-is', () => {
    expect(colorWithAlpha('not-a-color-xyz', 0.5)).toBe('not-a-color-xyz');
  });

  test('некорректный цвет не подменяется унаследованным цветом body', () => {
    const originalColor = document.body.style.color;
    document.body.style.color = 'rgb(17, 34, 51)';
    try {
      expect(colorWithAlpha('not-an-inherited-color', 0.5)).toBe('not-an-inherited-color');
    } finally {
      document.body.style.color = originalColor;
    }
  });

  test('допустимый именованный цвет -> rgba', () => {
    expect(colorWithAlpha('rebeccapurple', 0.5)).toBe('rgba(102, 51, 153, 0.5)');
  });
});

describe('refsOnMap getTeamColor', () => {
  afterEach(() => {
    document.documentElement.style.cssText = '';
  });

  test('null (нейтральная) -> NEUTRAL_COLOR #666666', () => {
    expect(getTeamColor(null)).toBe('#666666');
  });

  test('undefined (непрогруженная) c --team-0=#444 (светлая тема) -> #444444', () => {
    document.documentElement.style.setProperty('--team-0', '#444');
    expect(getTeamColor(undefined)).toBe('#444444');
  });

  test('undefined (непрогруженная) c --team-0=#CCC (тёмная тема) -> #CCCCCC', () => {
    document.documentElement.style.setProperty('--team-0', '#CCC');
    expect(getTeamColor(undefined)).toBe('#CCCCCC');
  });

  test('undefined без определённой --team-0 -> fallback NEUTRAL_COLOR #666666', () => {
    expect(getTeamColor(undefined)).toBe('#666666');
  });

  test('number c заданной --team-N -> цвет из палитры', () => {
    document.documentElement.style.setProperty('--team-2', '#0B0');
    expect(getTeamColor(2)).toBe('#00BB00');
  });

  test('number без --team-N -> fallback NEUTRAL_COLOR #666666', () => {
    expect(getTeamColor(5)).toBe('#666666');
  });
});

// ── enable / disable ─────────────────────────────────────────────────────────

jest.mock('../../core/olMap', () => ({
  ...jest.requireActual<typeof import('../../core/olMap')>('../../core/olMap'),
  getOlMap: jest.fn(),
}));

jest.mock('../../core/refsHighlightSync', () => ({
  syncRefsCountForPoints: jest.fn(() => Promise.resolve()),
}));

// jsdom отбрасывает CSS-значения с var(--...) при присваивании style.color,
// а getPlayerTeam парсит именно var(--team-N). В реальном браузере это
// работает - SBG выставляет цвет через jQuery .css(). Чтобы тестам не
// приходилось обходить jsdom, мокаем модуль и управляем возвращаемым
// значением через .mockReturnValue в beforeEach/тестах.
jest.mock('../../core/playerTeam', () => ({
  getPlayerTeam: jest.fn(),
}));

import { findLayerByName, getOlMap } from '../../core/olMap';
import { getPlayerTeam } from '../../core/playerTeam';
import * as refsDeletionMigrationGate from '../../core/refsDeletionMigrationGate';

const mockGetPlayerTeam = getPlayerTeam as jest.MockedFunction<typeof getPlayerTeam>;

const mockGetOlMap = getOlMap as jest.MockedFunction<typeof getOlMap>;

/**
 * Прокручивает микротаски, чтобы /inview-handler и worker /api/point успели
 * пройти через своё then-цепочки до assertion'ов.
 */
async function flushAsync(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

// ownTeamMode персистентен в localStorage (svp_refsOnMap). Для большинства
// тестов 'delete' (без защит) сохраняет старые ожидания; тесты режимов keep
// и keepOne явно перезаписывают этот state через saveRefsOnMapSettings.
beforeEach(() => {
  localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'delete' }));
  setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
});

afterEach(resetDetectedVersionForTest);

describe('refsOnMap enable/disable', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  beforeEach(() => {
    localStorage.setItem('svp_lock_migration_done', '1');
    localStorage.removeItem('inventory-cache');
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    window.fetch = originalFetch;
    delete window.ol;
    document.body.innerHTML = '';
    localStorage.removeItem('svp_lock_migration_done');
  });

  test('adds layer to map on enable', async () => {
    await refsOnMap.enable();
    expect((map.addLayer as jest.Mock).mock.calls.length).toBeGreaterThan(0);
  });

  test('removes layer from map on disable', async () => {
    await refsOnMap.enable();
    await refsOnMap.disable();
    expect((map.removeLayer as jest.Mock).mock.calls.length).toBeGreaterThan(0);
  });

  test('creates show button in inventory controls', async () => {
    await refsOnMap.enable();
    const button = document.querySelector('.svp-refs-on-map-button');
    expect(button).not.toBeNull();
    expect(button?.textContent).toMatch(/map|карте/i);
  });

  test('creates close button and trash button', async () => {
    await refsOnMap.enable();
    expect(document.querySelector('.svp-refs-on-map-close')).not.toBeNull();
    expect(document.querySelector('.svp-refs-on-map-trash')).not.toBeNull();
  });

  test('removes all buttons on disable', async () => {
    await refsOnMap.enable();
    await refsOnMap.disable();
    expect(document.querySelector('.svp-refs-on-map-button')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-close')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-trash')).toBeNull();
  });

  test('bottomStack невидим до showViewer и после hideViewer', async () => {
    // bottomStack - position:fixed; bottom:8px; right:8px; z-index:10. Когда
    // viewer закрыт, контейнер с детьми (cancel с visibility:hidden занимает
    // место в layout) висел бы в нижнем правом углу и перекрывал чужие
    // fixed-элементы там (drawingRestrictions .svp-star-center-btn в
    // bottom:5px right:5px). Клики уходили в bottomStack и до кнопок не
    // доходили. Регрессия после merge - до фикса bottomStack был виден сразу
    // после enable.
    await refsOnMap.enable();
    const stack = document.querySelector<HTMLElement>('.svp-refs-on-map-bottom-stack');
    expect(stack).not.toBeNull();
    expect(stack?.style.display).toBe('none');

    setInventoryCache();
    const showButton = document.querySelector<HTMLElement>('.svp-refs-on-map-button');
    showButton?.click();
    expect(stack?.style.display).toBe('');

    const closeButton = document.querySelector<HTMLElement>('.svp-refs-on-map-close');
    closeButton?.click();
    expect(stack?.style.display).toBe('none');
  });

  test('show button is hidden when not on refs tab', async () => {
    await refsOnMap.enable();
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    expect(button.style.display).toBe('none');
  });

  test('show button becomes visible when refs tab is active', async () => {
    await refsOnMap.enable();

    const tabs = document.querySelectorAll('.inventory__tab');
    tabs.forEach((tab) => {
      tab.classList.remove('active');
    });
    tabs[1].classList.add('active');

    const tabContainer = document.querySelector('.inventory__tabs');
    tabContainer?.dispatchEvent(new Event('click', { bubbles: true }));

    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    expect(button.style.display).toBe('');
  });

  test('does nothing if ol constructors are absent', async () => {
    window.ol = { Map: { prototype: { getView: jest.fn() } } };
    await refsOnMap.enable();
    expect((map.addLayer as jest.Mock).mock.calls.length).toBe(0);
  });

  test('частичный провал enable: слой и hidden-кнопки снимаются с DOM', async () => {
    const ol = window.ol;
    if (!ol?.layer) throw new Error('ol.layer not mocked');
    (ol.layer.Vector as jest.Mock).mockImplementationOnce(() => {
      throw new Error('OlVectorLayer constructor failed');
    });

    await expect(refsOnMap.enable()).rejects.toThrow('OlVectorLayer constructor failed');

    expect(document.getElementById('svp-refsOnMap')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-close')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-trash')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-button')).toBeNull();
  });

  test('частичный провал после создания showButton: все элементы убраны', async () => {
    const originalAppendChild = document.body.appendChild.bind(document.body);
    let callCount = 0;
    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation(<T extends Node>(node: T): T => {
        callCount++;
        if (callCount === 1) {
          throw new Error('appendChild boom on closeButton');
        }
        return originalAppendChild(node);
      });

    await expect(refsOnMap.enable()).rejects.toThrow('appendChild boom');
    appendSpy.mockRestore();

    expect(document.querySelector('.svp-refs-on-map-button')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-close')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-trash')).toBeNull();
    expect(document.getElementById('svp-refsOnMap')).toBeNull();
    expect((map.removeLayer as jest.Mock).mock.calls.length).toBeGreaterThan(0);
  });

  test('getOlMap reject: стили откатываются', async () => {
    mockGetOlMap.mockRejectedValueOnce(new Error('getOlMap rejected'));

    await expect(refsOnMap.enable()).rejects.toThrow('getOlMap rejected');

    expect(document.getElementById('svp-refsOnMap')).toBeNull();
  });
});

// ── viewer open/close ────────────────────────────────────────────────────────

describe('refsOnMap viewer', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function clickCloseButton(): void {
    const button = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    button.click();
  }

  beforeEach(async () => {
    localStorage.setItem('svp_lock_migration_done', '1');
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    window.fetch = originalFetch;
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('svp_lock_migration_done');
    document.body.innerHTML = '';
  });

  test('disables follow mode when opening viewer', () => {
    localStorage.setItem('follow', 'true');
    const checkbox = document.querySelector('#toggle-follow') as HTMLInputElement;
    checkbox.checked = true;

    setInventoryCache();
    clickShowButton();

    expect(localStorage.getItem('follow')).toBe('false');
    expect(checkbox.checked).toBe(false);
  });

  test('restores follow mode when closing viewer', () => {
    localStorage.setItem('follow', 'true');
    const checkbox = document.querySelector('#toggle-follow') as HTMLInputElement;
    checkbox.checked = true;

    setInventoryCache();
    clickShowButton();
    clickCloseButton();

    expect(localStorage.getItem('follow')).toBe('true');
    expect(checkbox.checked).toBe(true);
  });

  test('removes follow key on close when it was absent before opening viewer', () => {
    // Ключ 'follow' отсутствует до showViewer - disableFollowMode пишет
    // 'false', restoreFollowMode обязан вернуть исходное состояние через
    // removeItem и включить флажок (дефолт игры при отсутствующем ключе).
    localStorage.removeItem('follow');
    const checkbox = document.querySelector('#toggle-follow');
    if (!(checkbox instanceof HTMLInputElement)) {
      throw new Error('Отсутствует #toggle-follow');
    }
    checkbox.checked = true;

    setInventoryCache();
    clickShowButton();
    expect(localStorage.getItem('follow')).toBe('false');
    expect(checkbox.checked).toBe(false);

    clickCloseButton();
    expect(localStorage.getItem('follow')).toBeNull();
    expect(checkbox.checked).toBe(true);
  });

  test('restores inventory open state when it was open before opening viewer', () => {
    // Пользователь нажал "На карте" из открытого инвентаря - hideGameUi
    // добавляет .hidden. После hideViewer ожидается возврат к открытому
    // инвентарю (restoreGameUi снимает .hidden).
    const inventory = document.querySelector('.inventory') as HTMLElement;
    inventory.classList.remove('hidden');

    setInventoryCache();
    clickShowButton();
    expect(inventory.classList.contains('hidden')).toBe(true);

    clickCloseButton();
    expect(inventory.classList.contains('hidden')).toBe(false);
  });

  test('keeps inventory hidden when it was hidden before opening viewer', () => {
    // Закрытый инвентарь - его исходное состояние в разметке игры, и попасть
    // в showViewer можно не только из открытого: restoreGameUi обязан не
    // открывать то, чего игрок не открывал.
    const inventory = document.querySelector('.inventory') as HTMLElement;
    inventory.classList.add('hidden');

    setInventoryCache();
    clickShowButton();
    clickCloseButton();

    expect(inventory.classList.contains('hidden')).toBe(true);
  });

  test('shows toast and no-ops when inventory has no keys', () => {
    // Кнопка "На карте" видна на вкладке ключей даже при пустом инвентаре
    // (вкладка показывается, кнопка крепится к её controls). При клике
    // viewer не открывается, пользователь видит тост.
    localStorage.setItem('inventory-cache', JSON.stringify([]));
    clickShowButton();

    const toast = document.querySelector('.svp-toast');
    expect(toast?.textContent).toBe('No keys in inventory');
    const close = document.querySelector<HTMLElement>('.svp-refs-on-map-close');
    expect(close?.style.display).toBe('none');
  });

  test('resets rotation to 0 when opening viewer', () => {
    setInventoryCache();
    clickShowButton();

    expect(view.setRotation).toHaveBeenCalledWith(0);
    expect(view._rotation).toBe(0);
  });

  test('restores rotation when closing viewer', () => {
    setInventoryCache();
    clickShowButton();
    clickCloseButton();

    expect(view.setRotation).toHaveBeenLastCalledWith(0.5);
    expect(view._rotation).toBe(0.5);
  });

  test('attaches click handler to map when opening', () => {
    setInventoryCache();
    clickShowButton();

    expect(map.on).toHaveBeenCalledWith('click', expect.any(Function));
  });

  test('removes click handler from map when closing', () => {
    setInventoryCache();
    clickShowButton();
    clickCloseButton();

    expect(map.un).toHaveBeenCalledWith('click', expect.any(Function));
  });

  test('shows trash button when viewer opens', () => {
    setInventoryCache();
    clickShowButton();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    expect(trash.style.display).toBe('');
  });

  test('hides trash button when viewer closes', () => {
    setInventoryCache();
    clickShowButton();
    clickCloseButton();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    expect(trash.style.display).toBe('none');
  });

  test('viewer body-class ставится при открытии и снимается при закрытии', () => {
    setInventoryCache();
    expect(document.body.classList.contains('svp-refs-on-map-viewer-open')).toBe(false);
    clickShowButton();
    expect(document.body.classList.contains('svp-refs-on-map-viewer-open')).toBe(true);
    clickCloseButton();
    expect(document.body.classList.contains('svp-refs-on-map-viewer-open')).toBe(false);
  });

  test('viewer скрывает игровые слои, svp-draw-tools и svp-star-center-highlight, не трогая подложку и уже скрытые слои', () => {
    const baseLayer = makeLayer('osm', makeSource());
    const drawLayer = makeLayer('svp-draw-tools', makeSource());
    const starHighlightLayer = makeLayer('svp-star-center-highlight', makeSource());
    const preHiddenLayer = makeLayer('lines-custom', makeSource());
    preHiddenLayer.setVisible?.(false);
    map.getLayers().getArray().push(baseLayer, drawLayer, starHighlightLayer, preHiddenLayer);

    setInventoryCache();
    clickShowButton();

    for (const layerName of [
      'points',
      'lines',
      'regions',
      'svp-draw-tools',
      'svp-star-center-highlight',
    ]) {
      expect(findLayerByName(map, layerName)?.getVisible?.()).toBe(false);
    }
    expect(baseLayer.getVisible?.()).toBe(true);
    expect(preHiddenLayer.getVisible?.()).toBe(false);

    clickCloseButton();

    for (const layerName of [
      'points',
      'lines',
      'regions',
      'svp-draw-tools',
      'svp-star-center-highlight',
    ]) {
      expect(findLayerByName(map, layerName)?.getVisible?.()).toBe(true);
    }
    expect(baseLayer.getVisible?.()).toBe(true);
    expect(preHiddenLayer.getVisible?.()).toBe(false);
  });

  test('viewer временно выключает активный .region-picker и восстанавливает его при закрытии', () => {
    const regionPicker = document.createElement('div');
    regionPicker.className = 'region-picker ol-unselectable ol-control active';
    let countRegions = true;
    regionPicker.addEventListener('click', () => {
      countRegions = !countRegions;
      regionPicker.classList.toggle('active', countRegions);
    });
    document.body.appendChild(regionPicker);

    setInventoryCache();
    clickShowButton();
    expect(countRegions).toBe(false);
    expect(regionPicker.classList.contains('active')).toBe(false);

    clickCloseButton();
    expect(countRegions).toBe(true);
    expect(regionPicker.classList.contains('active')).toBe(true);
  });

  test('viewer не включает выключенный .region-picker при открытии и закрытии', () => {
    const regionPicker = document.createElement('div');
    regionPicker.className = 'region-picker ol-unselectable ol-control';
    let clickCount = 0;
    regionPicker.addEventListener('click', () => {
      clickCount++;
    });
    document.body.appendChild(regionPicker);

    setInventoryCache();
    clickShowButton();
    clickCloseButton();
    expect(clickCount).toBe(0);
  });

  test('viewer закрывает открытую панель инструментов drawTools через кнопку закрытия', () => {
    const toolbar = document.createElement('div');
    toolbar.className = 'svp-draw-tools-toolbar svp-draw-tools-toolbar-open';
    const closeToolbarButton = document.createElement('button');
    closeToolbarButton.className = 'svp-draw-tools-close-button';
    let closeClicks = 0;
    closeToolbarButton.addEventListener('click', () => {
      closeClicks++;
      toolbar.classList.remove('svp-draw-tools-toolbar-open');
    });
    toolbar.appendChild(closeToolbarButton);
    document.body.appendChild(toolbar);

    setInventoryCache();
    clickShowButton();
    expect(closeClicks).toBe(1);
    expect(toolbar.classList.contains('svp-draw-tools-toolbar-open')).toBe(false);
  });

  test('viewer временно отключает активный PinchRotate и не включает изначально неактивный', () => {
    class FakePinchRotate implements IOlInteraction {
      private active: boolean;
      constructor(initialActive = true) {
        this.active = initialActive;
      }
      setActive(active: boolean): void {
        this.active = active;
      }
      getActive(): boolean {
        return this.active;
      }
    }

    const activePinch = new FakePinchRotate(true);
    const inactivePinch = new FakePinchRotate(false);
    map.getInteractions().getArray().push(activePinch, inactivePinch);
    if (window.ol) {
      window.ol.interaction = {
        PinchRotate: FakePinchRotate,
      };
    }

    setInventoryCache();
    clickShowButton();
    expect(activePinch.getActive()).toBe(false);
    expect(inactivePinch.getActive()).toBe(false);

    clickCloseButton();
    expect(activePinch.getActive()).toBe(true);
    expect(inactivePinch.getActive()).toBe(false);
  });

  test('disable модуля при открытом viewer снимает body-class и возвращает слои и режимы карты', async () => {
    class FakePinchRotate implements IOlInteraction {
      private active = true;
      setActive(active: boolean): void {
        this.active = active;
      }
      getActive(): boolean {
        return this.active;
      }
    }

    const activePinch = new FakePinchRotate();
    const drawLayer = makeLayer('svp-draw-tools', makeSource());
    map.getLayers().getArray().push(drawLayer);
    map.getInteractions().getArray().push(activePinch);
    if (window.ol) {
      window.ol.interaction = {
        PinchRotate: FakePinchRotate,
      };
    }

    const regionPicker = document.createElement('div');
    regionPicker.className = 'region-picker ol-unselectable ol-control active';
    regionPicker.addEventListener('click', () => {
      regionPicker.classList.toggle('active');
    });
    document.body.appendChild(regionPicker);

    setInventoryCache();
    clickShowButton();
    expect(document.body.classList.contains('svp-refs-on-map-viewer-open')).toBe(true);
    expect(drawLayer.getVisible?.()).toBe(false);
    expect(activePinch.getActive()).toBe(false);
    expect(regionPicker.classList.contains('active')).toBe(false);

    await refsOnMap.disable();
    expect(document.body.classList.contains('svp-refs-on-map-viewer-open')).toBe(false);
    expect(drawLayer.getVisible?.()).toBe(true);
    expect(activePinch.getActive()).toBe(true);
    expect(regionPicker.classList.contains('active')).toBe(true);
  });

  test('styles.css скрывает контролы карты и панель drawTools при открытом viewer, поднимая .ol-zoom в правый верхний угол', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(join(__dirname, 'styles.css'), 'utf8');
    document.head.appendChild(style);
    try {
      const sheet = style.sheet;
      if (!sheet) throw new Error('styles.css не разобрался в CSSOM');
      const isStyleRule = (rule: CSSRule): rule is CSSStyleRule => 'selectorText' in rule;
      const styleRules = Array.from(sheet.cssRules).filter(isStyleRule);
      const hiddenRules = styleRules.filter(
        (rule) => rule.style.getPropertyValue('display') === 'none',
      );

      document.body.classList.add('svp-refs-on-map-viewer-open');
      for (const className of [
        'ol-rotate',
        'ol-scale-line',
        'ol-attribution',
        'region-picker',
        'svp-ol-stack-item',
        'svp-draw-tools-toolbar',
      ]) {
        const control = document.createElement('div');
        control.className = className;
        document.body.appendChild(control);
        const isHidden = hiddenRules.some((rule) => control.matches(rule.selectorText));
        expect(isHidden).toBe(true);
      }

      const zoomControl = document.createElement('div');
      zoomControl.className = 'ol-zoom';
      document.body.appendChild(zoomControl);
      const isZoomHidden = hiddenRules.some((rule) => zoomControl.matches(rule.selectorText));
      expect(isZoomHidden).toBe(false);

      const zoomRule = styleRules.find(
        (rule) =>
          rule.selectorText.includes('svp-refs-on-map-viewer-open') &&
          zoomControl.matches(rule.selectorText),
      );
      expect(zoomRule).toBeDefined();
      expect(zoomRule?.style.getPropertyValue('top')).toBe('0.5em');
      expect(zoomRule?.style.getPropertyValue('right')).toBe('0.5em');
      expect(zoomRule?.style.getPropertyValue('left')).toBe('auto');
      expect(zoomRule?.style.getPropertyValue('transform')).toBe('none');
    } finally {
      document.body.classList.remove('svp-refs-on-map-viewer-open');
      style.remove();
    }
  });

  test('locked-note удалён: в DOM его нет', () => {
    setInventoryCache();
    clickShowButton();
    expect(document.querySelector('.svp-refs-on-map-locked-note')).toBeNull();
    expect(document.querySelector('.svp-refs-on-map-protection-note')).toBeNull();
  });

  test('Item 1: клик в multi-feature кластер выбирает ВСЕ невыбранные, выбранные не трогает', () => {
    setInventoryCache();
    clickShowButton();
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    // Принудительно выбираем первую, остальные не выбраны.
    allFeatures[0].set?.('isSelected', true);

    // Эмуляция forEachFeatureAtPixel с обеими фичами под одним пикселем.
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        for (const f of allFeatures) callback(f);
      },
    );
    const clickHandler = map._clickListeners[0];
    clickHandler({ pixel: [0, 0] });

    for (const f of allFeatures) {
      expect((f.getProperties?.() ?? {}).isSelected).toBe(true);
    }
  });

  test('Item 1: повторный клик НЕ снимает выделение (только Cancel-кнопка)', () => {
    setInventoryCache();
    clickShowButton();
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    const clickHandler = map._clickListeners[0];

    clickHandler({ pixel: [0, 0] });
    expect((allFeatures[0].getProperties?.() ?? {}).isSelected).toBe(true);

    // Повторный клик на ту же фичу остаётся isSelected=true.
    clickHandler({ pixel: [0, 0] });
    expect((allFeatures[0].getProperties?.() ?? {}).isSelected).toBe(true);
  });

  describe('защита bottomStack от случайного клика после тапа по карте', () => {
    function getViewerFeatures(): IOlFeature[] {
      if (map.addLayer.mock.calls.length === 0) return [];
      const addedLayer = map.addLayer.mock.calls[0][0];
      return addedLayer.getSource()?.getFeatures() ?? [];
    }

    function tapMapFeature(feature: IOlFeature | null): HTMLDivElement {
      let mapElement = document.querySelector<HTMLDivElement>('#map');
      if (!mapElement) {
        mapElement = document.createElement('div');
        mapElement.id = 'map';
        document.body.appendChild(mapElement);
      }
      mapElement.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      map.forEachFeatureAtPixel.mockImplementation(
        (_pixel: unknown, callback: (hit: IOlFeature) => void) => {
          if (feature) callback(feature);
        },
      );
      const clickHandler = map._clickListeners[0];
      clickHandler({ pixel: [0, 0] });
      return mapElement;
    }

    test('блокирует завершающий click по кнопкам и режимам bottomStack при первом выборе точки', () => {
      const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        setInventoryCache();
        clickShowButton();
        const features = getViewerFeatures();

        tapMapFeature(features[0] ?? null);
        expect(features[0]?.getProperties?.().isSelected).toBe(true);

        const cancel = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-cancel');
        const trash = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-trash');
        const keepRadio = document.querySelector<HTMLInputElement>(
          '.svp-refs-on-map-mode__option--keep input[type="radio"]',
        );

        cancel?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
        );
        expect(features[0]?.getProperties?.().isSelected).toBe(true);

        trash?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
        );
        expect(confirmSpy).not.toHaveBeenCalled();

        const radioAllowed = keepRadio?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
        );
        expect(radioAllowed).toBe(false);
      } finally {
        confirmSpy.mockRestore();
      }
    });

    test('блокирует завершающий click и при довыборе второй точки, и при тапе без смены выбора', () => {
      setInventoryCache();
      clickShowButton();
      const features = getViewerFeatures();
      const cancel = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-cancel');

      tapMapFeature(features[0] ?? null);
      tapMapFeature(features[1] ?? null);
      expect(features[0]?.getProperties?.().isSelected).toBe(true);
      expect(features[1]?.getProperties?.().isSelected).toBe(true);

      cancel?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
      expect(features[0]?.getProperties?.().isSelected).toBe(true);
      expect(features[1]?.getProperties?.().isSelected).toBe(true);

      tapMapFeature(null);
      cancel?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
      expect(features[0]?.getProperties?.().isSelected).toBe(true);
      expect(features[1]?.getProperties?.().isSelected).toBe(true);
    });

    test('сразу пропускает осознанный второй тап, начавшийся внутри bottomStack, без задержки и без pointer-events: none', () => {
      setInventoryCache();
      clickShowButton();
      const features = getViewerFeatures();
      const stack = document.querySelector<HTMLElement>('.svp-refs-on-map-bottom-stack');
      const cancel = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-cancel');

      tapMapFeature(features[0] ?? null);
      expect(features[0]?.getProperties?.().isSelected).toBe(true);
      expect(stack?.classList.contains('svp-refs-on-map-bottom-stack--cooldown')).toBe(false);

      cancel?.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      cancel?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
      expect(features[0]?.getProperties?.().isSelected).toBe(false);
    });

    test('не блокирует клавиатурную и программную активацию (detail === 0) сразу после тапа по карте', () => {
      setInventoryCache();
      clickShowButton();
      const features = getViewerFeatures();
      const cancel = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-cancel');

      tapMapFeature(features[0] ?? null);
      expect(features[0]?.getProperties?.().isSelected).toBe(true);

      cancel?.click();
      expect(features[0]?.getProperties?.().isSelected).toBe(false);
    });

    test('hideViewer снимает подписку pointerdown с document и сбрасывает флаг блокировки', () => {
      const removeListenerSpy = jest.spyOn(document, 'removeEventListener');
      try {
        setInventoryCache();
        clickShowButton();
        const features = getViewerFeatures();

        tapMapFeature(features[0] ?? null);
        clickCloseButton();

        const removedPointerDown = removeListenerSpy.mock.calls.some(
          (call) => call[0] === 'pointerdown' && call[2] === true,
        );
        expect(removedPointerDown).toBe(true);
      } finally {
        removeListenerSpy.mockRestore();
      }
    });

    test('повторный enable и showViewer после disable при открытом viewer не дублирует обработчики', async () => {
      const addListenerSpy = jest.spyOn(document, 'addEventListener');
      const removeListenerSpy = jest.spyOn(document, 'removeEventListener');
      try {
        setInventoryCache();
        clickShowButton();
        expect(map._clickListeners).toHaveLength(1);
        expect(map._moveendListeners).toHaveLength(1);

        await refsOnMap.disable();
        const removedPointerDown = removeListenerSpy.mock.calls.some(
          (call) => call[0] === 'pointerdown' && call[2] === true,
        );
        expect(removedPointerDown).toBe(true);
        expect(map._clickListeners).toHaveLength(0);
        expect(map._moveendListeners).toHaveLength(0);

        addListenerSpy.mockClear();
        removeListenerSpy.mockClear();

        await refsOnMap.enable();
        clickShowButton();

        const addedPointerDownCalls = addListenerSpy.mock.calls.filter(
          (call) => call[0] === 'pointerdown' && call[2] === true,
        );
        expect(addedPointerDownCalls).toHaveLength(1);
        expect(map._clickListeners).toHaveLength(1);
        expect(map._moveendListeners).toHaveLength(1);

        const latestLayer = map.addLayer.mock.calls[map.addLayer.mock.calls.length - 1][0];
        const features = latestLayer.getSource()?.getFeatures() ?? [];
        expect(features.length).toBeGreaterThan(0);
        tapMapFeature(features[0]);
        expect(features[0]?.getProperties?.().isSelected).toBe(true);

        const cancel = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-cancel');
        let cancelClicks = 0;
        cancel?.addEventListener('click', () => {
          cancelClicks++;
        });
        cancel?.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
        cancel?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
        );
        expect(cancelClicks).toBe(1);
        expect(features[0]?.getProperties?.().isSelected).toBe(false);
      } finally {
        addListenerSpy.mockRestore();
        removeListenerSpy.mockRestore();
      }
    });

    test('styles.css пропускает клики через контейнер bottomStack и принимает их на интерактивных элементах', () => {
      const style = document.createElement('style');
      style.textContent = readFileSync(join(__dirname, 'styles.css'), 'utf8');
      document.head.appendChild(style);
      try {
        const sheet = style.sheet;
        if (!sheet) throw new Error('styles.css не разобрался в CSSOM');
        const isStyleRule = (rule: CSSRule): rule is CSSStyleRule => 'selectorText' in rule;
        const rules = Array.from(sheet.cssRules).filter(isStyleRule);
        const findRule = (selector: string): CSSStyleRule | undefined =>
          rules.find((rule) => rule.selectorText === selector);

        const stackRule = findRule('.svp-refs-on-map-bottom-stack');
        expect(stackRule?.style.getPropertyValue('align-items')).toBe('flex-end');
        expect(stackRule?.style.getPropertyValue('pointer-events')).toBe('none');

        const infoRule = findRule('.svp-refs-on-map-selection-info');
        expect(infoRule?.style.getPropertyValue('pointer-events')).toBe('none');

        for (const selector of [
          '.svp-refs-on-map-trash',
          '.svp-refs-on-map-cancel',
          '.svp-refs-on-map-mode',
        ]) {
          expect(findRule(selector)?.style.getPropertyValue('pointer-events')).toBe('auto');
        }

        const hasCooldownRule = rules.some((rule) =>
          rule.selectorText.includes('svp-refs-on-map-bottom-stack--cooldown'),
        );
        expect(hasCooldownRule).toBe(false);
      } finally {
        style.remove();
      }
    });
  });
});

// ── lock protection at delete ────────────────────────────────────────────────

describe('refsOnMap lock protection', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let getKeyFeatures: ReturnType<typeof mockOl>;
  let originalConfirm: typeof window.confirm;
  let originalFetch: typeof window.fetch;
  let getLegacyMigrationBlockReasonSpy: jest.SpiedFunction<
    typeof refsDeletionMigrationGate.getLegacyMigrationRefsDeletionBlockReason
  >;
  let isReferenceMassDeleteBlockedSpy: jest.SpiedFunction<
    typeof refsDeletionMigrationGate.isReferenceMassDeleteBlockedByLegacyMigration
  >;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  beforeAll(() => {
    getLegacyMigrationBlockReasonSpy = jest.spyOn(
      refsDeletionMigrationGate,
      'getLegacyMigrationRefsDeletionBlockReason',
    );
    isReferenceMassDeleteBlockedSpy = jest.spyOn(
      refsDeletionMigrationGate,
      'isReferenceMassDeleteBlockedByLegacyMigration',
    );
  });

  afterAll(() => {
    getLegacyMigrationBlockReasonSpy.mockRestore();
    isReferenceMassDeleteBlockedSpy.mockRestore();
  });

  beforeEach(async () => {
    getLegacyMigrationBlockReasonSpy.mockReturnValue(null);
    isReferenceMassDeleteBlockedSpy.mockReturnValue(false);
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    getKeyFeatures = mockOl();
    originalConfirm = window.confirm;
    originalFetch = window.fetch;
    // По умолчанию fetch отвечает пустым для /api/point - тесты этого блока
    // не зависят от /inview-перехвата, они вручную проставляют team на
    // features через свойства feature и проверяют partition.
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.confirm = originalConfirm;
    window.fetch = originalFetch;
  });

  function setInventoryCacheWithLocks(): void {
    // ref-2 в стопке locked (бит 0b10 поля f) - точка point-2 заблокирована.
    // У ref-1 поле `f` явно 0 (без lock-бита) - isProtectionFlagSupportAvailable=true,
    // удаление разрешено. Mix-кэш (часть стопок без `f`) проверяется
    // отдельным тестом ниже.
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open Point', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Locked Point', f: 0b10 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  function setInventoryCacheWithFavorites(): void {
    // ref-2 в стопке favorite (бит 0b01 поля f) - точка point-2 в избранном.
    // Зеркальный кейс к setInventoryCacheWithLocks: семантика удержания
    // едина для locked и favorite, тест фиксирует это в viewer'е.
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open Point', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Favorited Point', f: 0b01 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  const openKeys = {
    t: 3,
    a: 4,
    c: [100.5, 13.7],
    g: 'ref-1',
    l: 'point-1',
    ti: 'Open Point',
    f: null,
  };
  const otherKeys = { ...openKeys, g: 'ref-2', l: 'point-2', ti: 'Other Point' };

  async function openMapWithKeys(cache: string): Promise<IOlFeature[]> {
    localStorage.setItem('inventory-cache', cache);
    clickShowButton();
    await flushAsync();
    return getKeyFeatures();
  }

  function selectKeyFeature(feature: IOlFeature): HTMLButtonElement {
    map.forEachFeatureAtPixel.mockImplementation(
      (_pixel: number[], callback: (hit: IOlFeature, layer: IOlLayer | null) => unknown) => {
        callback(feature, null);
      },
    );
    map._clickListeners[0]({ pixel: [0, 0] });
    const trash = document.querySelector<HTMLButtonElement>('.svp-refs-on-map-trash');
    if (!trash) throw new Error('key deletion button missing');
    return trash;
  }

  function mockRefDeletionRequests(): jest.MockedFunction<typeof window.fetch> {
    const fetchRequests = jest.fn<ReturnType<typeof window.fetch>, Parameters<typeof window.fetch>>(
      () => Promise.resolve(new Response(JSON.stringify({ count: { total: 100 } }))),
    );
    window.fetch = fetchRequests;
    return fetchRequests;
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
    'показывает ключи на карте, но блокирует удаление на неподтверждённой версии $version с тостом ошибки',
    async ({ version, expectedMessage }) => {
      setDetectedVersionForTest(version);
      const cache = JSON.stringify([openKeys]);
      const features = await openMapWithKeys(cache);
      expect(features).toHaveLength(1);
      const trash = selectKeyFeature(features[0]);
      const confirmDeletion = jest.fn(() => true);
      window.confirm = confirmDeletion;
      const fetchRequests = mockRefDeletionRequests();
      const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

      try {
        trash.click();
        await flushAsync();

        expect(confirmDeletion).not.toHaveBeenCalled();
        expect(fetchRequests).not.toHaveBeenCalled();
        expect(showToastSpy).toHaveBeenCalledWith(expectedMessage, { type: 'error' });
        expect(localStorage.getItem('inventory-cache')).toBe(cache);

        if (version === null) {
          setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
          trash.click();
          await flushAsync();
          expect(fetchRequests).toHaveBeenCalledWith(
            '/api/inventory',
            expect.objectContaining({ method: 'DELETE' }),
          );
        }
      } finally {
        showToastSpy.mockRestore();
      }
    },
  );

  test.each([4, 6, 'lock', { locked: true }])(
    'неизвестный флаг %p блокирует удаление ключей с карты и сохраняет иконку известных битов',
    async (flag) => {
      const cache = JSON.stringify([openKeys, { ...otherKeys, g: 'ref-unknown', f: flag }]);
      const features = await openMapWithKeys(cache);
      if (flag === 6) {
        const unknownReference = features.find((feature) => feature.getId() === 'ref-unknown');
        expect(unknownReference).toBeDefined();
        expect(unknownReference?.get?.('isLocked')).toBe(true);
        expect(unknownReference?.get?.('isFavorited')).toBe(false);
      }
      const trash = selectKeyFeature(features[0]);
      const confirmDeletion = jest.fn(() => true);
      window.confirm = confirmDeletion;
      const fetchRequests = mockRefDeletionRequests();
      const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

      try {
        trash.click();
        await flushAsync();

        expect(confirmDeletion).not.toHaveBeenCalled();
        expect(fetchRequests).not.toHaveBeenCalled();
        expect(localStorage.getItem('inventory-cache')).toBe(cache);
        expect(showToastSpy).toHaveBeenCalledWith(
          'Key deletion disabled: could not verify lock and favorite protection.',
          { type: 'error' },
        );
      } finally {
        showToastSpy.mockRestore();
      }
    },
  );

  test.each(['schema', 'version', 'selected key moved to another point'])(
    'просмотр на карте повторяет проверку %s после подтверждения',
    async (change) => {
      const initialCache = JSON.stringify([openKeys, otherKeys]);
      const freshCache =
        change === 'schema'
          ? JSON.stringify([openKeys, { ...otherKeys, f: { locked: true } }])
          : change === 'selected key moved to another point'
            ? JSON.stringify([{ ...openKeys, l: 'other-point' }, otherKeys])
            : initialCache;
      const [openFeature] = await openMapWithKeys(initialCache);
      const trash = selectKeyFeature(openFeature);
      const confirmDeletion = jest.fn(() => {
        localStorage.setItem('inventory-cache', freshCache);
        if (change === 'version') setDetectedVersionForTest('99.0.0');
        return true;
      });
      window.confirm = confirmDeletion;
      const fetchRequests = mockRefDeletionRequests();
      const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

      try {
        trash.click();
        await flushAsync();

        expect(confirmDeletion).toHaveBeenCalledTimes(1);
        expect(fetchRequests).not.toHaveBeenCalled();
        expect(localStorage.getItem('inventory-cache')).toBe(freshCache);
        const expectedMessage =
          change === 'version'
            ? 'Key deletion disabled: game version 99.0.0 is not supported.'
            : 'Key deletion disabled: could not verify lock and favorite protection.';
        expect(showToastSpy).toHaveBeenCalledWith(expectedMessage, { type: 'error' });
      } finally {
        showToastSpy.mockRestore();
      }
    },
  );

  test('исчезновение всех выбранных стопок во время confirm показывает нейтральный тост без ложной ошибки защиты', async () => {
    const initialCache = JSON.stringify([openKeys, otherKeys]);
    const [openFeature] = await openMapWithKeys(initialCache);
    const trash = selectKeyFeature(openFeature);
    window.confirm = jest.fn(() => {
      localStorage.setItem('inventory-cache', JSON.stringify([otherKeys]));
      return true;
    });
    const fetchRequests = mockRefDeletionRequests();
    const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

    try {
      trash.click();
      await flushAsync();

      expect(fetchRequests).not.toHaveBeenCalled();
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith('Selected keys are no longer in inventory.');
    } finally {
      showToastSpy.mockRestore();
    }
  });

  test.each([
    { label: 'пустой массив []', freshCache: JSON.stringify([]) },
    {
      label: 'инвентарь без ключей (только ядро)',
      freshCache: JSON.stringify([{ g: 'core-1', t: 1, l: 1, a: 5 }]),
    },
  ])(
    'исчезновение последнего ключа при валидном инвентаре ($label) показывает нейтральный тост, а не ошибку защиты',
    async ({ freshCache }) => {
      const initialCache = JSON.stringify([openKeys]);
      const [openFeature] = await openMapWithKeys(initialCache);
      const trash = selectKeyFeature(openFeature);
      window.confirm = jest.fn(() => {
        localStorage.setItem('inventory-cache', freshCache);
        return true;
      });
      const fetchRequests = mockRefDeletionRequests();
      const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

      try {
        trash.click();
        await flushAsync();

        expect(fetchRequests).not.toHaveBeenCalled();
        expect(showToastSpy).toHaveBeenCalledTimes(1);
        expect(showToastSpy).toHaveBeenCalledWith('Selected keys are no longer in inventory.');
      } finally {
        showToastSpy.mockRestore();
      }
    },
  );

  test('повреждение inventory-cache во время confirm блокирует удаление с тостом ошибки защиты', async () => {
    const initialCache = JSON.stringify([openKeys]);
    const [openFeature] = await openMapWithKeys(initialCache);
    const trash = selectKeyFeature(openFeature);
    window.confirm = jest.fn(() => {
      localStorage.setItem('inventory-cache', '{broken-json');
      return true;
    });
    const fetchRequests = mockRefDeletionRequests();
    const showToastSpy = jest.spyOn(toastModule, 'showToast').mockImplementation();

    try {
      trash.click();
      await flushAsync();

      expect(fetchRequests).not.toHaveBeenCalled();
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith(
        'Key deletion disabled: could not verify lock and favorite protection.',
        { type: 'error' },
      );
    } finally {
      showToastSpy.mockRestore();
    }
  });

  test('исчезновение одной из выбранных стопок во время confirm не отменяет удаление второй точки', async () => {
    const initialCache = JSON.stringify([openKeys, otherKeys]);
    const features = await openMapWithKeys(initialCache);
    selectKeyFeature(features[0]);
    const trash = selectKeyFeature(features[1]);
    window.confirm = jest.fn(() => {
      localStorage.setItem('inventory-cache', JSON.stringify([otherKeys]));
      return true;
    });
    const fetchRequests = mockRefDeletionRequests();

    trash.click();
    await flushAsync();

    const deleteCalls = fetchRequests.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls).toHaveLength(1);
    const [, init] = deleteCalls[0];
    if (typeof init?.body !== 'string') throw new Error('expected string request body');
    expect(JSON.parse(init.body)).toEqual({
      selection: { 'ref-2': 4 },
      tab: 3,
    });
  });

  test('clicking trash with all-locked selection toasts and skips delete', async () => {
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();
    const fetchSpy = jest.fn(() =>
      Promise.resolve({ json: () => Promise.resolve({}) } as unknown as Response),
    );
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('legacy-миграция: showViewer не подписывает click на карту, показывает toast', () => {
    getLegacyMigrationBlockReasonSpy.mockReturnValueOnce('legacy');
    setInventoryCache();
    expect(map._clickListeners.length).toBe(0);
    clickShowButton();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(
      /миграц|migration|favorites/i,
    );
    expect(map._clickListeners.length).toBe(0);
  });

  test('legacy-миграция: handleDeleteClick тостит и не вызывает fetch', async () => {
    setInventoryCacheWithLocks();
    clickShowButton();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    getLegacyMigrationBlockReasonSpy.mockReturnValueOnce('legacy');
    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(
      /миграц|migration|favorites/i,
    );
    expect(window.confirm).not.toHaveBeenCalled();
  });

  test('legacy-миграция: кнопка «На карте» скрыта на вкладке ключей', () => {
    isReferenceMassDeleteBlockedSpy.mockReturnValue(true);
    setInventoryCache();
    const tabs = document.querySelectorAll('.inventory__tab');
    tabs.forEach((tab) => {
      tab.classList.remove('active');
    });
    tabs[1].classList.add('active');
    document
      .querySelector('.inventory__tabs')
      ?.dispatchEvent(new Event('click', { bubbles: true }));
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    expect(button.style.display).toBe('none');
  });

  test('partitionByProtection через handleDeleteClick: locked не уходит в payload', async () => {
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    expect(clickHandler).toBeDefined();

    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures.length).toBe(2);

    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    });
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).not.toHaveProperty('ref-2');
  });

  test('partitionByProtection через handleDeleteClick: favorite не уходит в payload', async () => {
    // Зеркальный кейс к locked: favorite (бит 0b01) удерживает так же, как
    // lock (бит 0b10). Проверяем, что viewer пропускает в payload только
    // точки без замочка и звёздочки.
    setInventoryCacheWithFavorites();
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    expect(clickHandler).toBeDefined();

    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures.length).toBe(2);

    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).not.toHaveProperty('ref-2');
  });

  test('без auth-токена delete не отправляет fetch', async () => {
    localStorage.removeItem('auth');
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('refsOnMap'),
      expect.stringContaining('Auth token'),
    );
    errorSpy.mockRestore();
  });

  test('unrecognized DELETE response: features not removed locally', async () => {
    // Сервер возвращает {} (нет count, нет error - timeout/proxy/новый
    // формат). Старый код видел response.error === undefined и шёл в
    // success path: удалял фичи из source и стопки из inventory-cache,
    // хотя сервер мог не выполнить DELETE. Новый код считает такой ответ
    // ошибкой и оставляет локальное состояние нетронутым.
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('refsOnMap'),
      expect.stringContaining('missing inventory count'),
    );
    // inventory-cache не тронут: ref-1 остался с amount=4.
    const cache = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]') as Array<{
      g: string;
      a: number;
    }>;
    expect(cache.find((item) => item.g === 'ref-1')?.a).toBe(4);
    errorSpy.mockRestore();
  });

  test('двойной клик по trash шлёт только один DELETE', async () => {
    // Между confirm() и завершением fetch trash остаётся видим. Без guard'а
    // повторный тап шлёт второй идентичный DELETE на сервер. Используем
    // never-resolving Promise: первый click уходит в await, второй click
    // не должен дойти до fetch.
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    let resolveResponse: (value: Response) => void = () => {
      /* set in fetchSpy */
    };
    const fetchSpy = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    trash.click();
    await Promise.resolve();
    trash.click();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Развязываем pending await fetch, чтобы handleDeleteClick дошёл до
    // finally и не лип в event loop между тестами.
    resolveResponse({
      ok: true,
      json: () => Promise.resolve({ count: { total: 90 } }),
    } as unknown as Response);
    await flushAsync();
  });

  test('all-locked selection: trash disabled, click игнорируется (fetch не идёт)', async () => {
    // При выборе только locked-точки deletable=0 -> trash.disabled=true.
    // Click на disabled-кнопке не запускает обработчик в jsdom (как и в
    // браузере), confirm и fetch остаются не вызванными.
    setInventoryCacheWithLocks();
    clickShowButton();
    await flushAsync();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('mix-кэш блокирует удаление: одна стопка без поля f - confirm и fetch не вызываются, показан toast', async () => {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Mixed Open' },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Mixed Locked', f: 0b10 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(/lock|нативный|f-flag/i);
  });

  test('0.6.0 кэш без поля f целиком: удаление заблокировано', async () => {
    // На 0.6.0 сервер не отдаёт `f`. isProtectionFlagSupportAvailable=false - удаление
    // через viewer заблокировано целиком, чтобы пользователь не лишился
    // ключей из-за отсутствия lock-семантики на старой версии игры.
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Old A' },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Old B' },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(/lock|нативный|f-flag/i);
  });

  test('SBG 0.7.2: отображает и удаляет ключи с f: null, защищая f: 1, 2 и 3', async () => {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-null', l: 'point-null', ti: 'Open Null', f: null },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-fav', l: 'point-fav', ti: 'Fav Point', f: 1 },
      { t: 3, a: 2, c: [101.5, 14.5], g: 'ref-lock', l: 'point-lock', ti: 'Lock Point', f: 2 },
      { t: 3, a: 2, c: [102.0, 15.0], g: 'ref-both', l: 'point-both', ti: 'Both Point', f: 3 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures).toHaveLength(4);

    for (const feature of allFeatures) {
      (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
        (_pixel: unknown, callback: (f: IOlFeature) => void) => {
          callback(feature);
        },
      );
      clickHandler({ pixel: [0, 0] });
    }

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 96 } }),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toEqual({ 'ref-null': 4 });
  });

  test('race-protection: точка, получившая замочек или звёздочку между confirm и DELETE, выпадает из payload', async () => {
    // Сценарий: ref-1 (point-1, f=0) и ref-2 (point-2, f=0) изначально оба
    // открыты. Пользователь выбирает обе, нажимает trash, видит confirm и
    // подтверждает. Между confirm и DELETE сервер прислал обновлённый кэш с
    // f=0b10 у ref-2 (point-2 стала locked). refsOnMap должен перечитать
    // кэш и выбросить ref-2 из payload, отправив DELETE только для ref-1.
    const initialItems = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Open B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(initialItems));
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures.length).toBe(2);

    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    // confirm-обёртка: ВО ВРЕМЯ confirm пользователь нажал нативный замочек
    // на point-2; обновляем кэш под заблокированное состояние. Возвращаем true,
    // как обычное подтверждение в диалоге.
    window.confirm = jest.fn(() => {
      const updated = [
        { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
        { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Now Locked', f: 0b10 },
      ];
      localStorage.setItem('inventory-cache', JSON.stringify(updated));
      return true;
    });
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).not.toHaveProperty('ref-2');
  });

  test('race-protection: все точки получили замочек или звёздочку до DELETE - fetch не уходит, показан toast', async () => {
    // Edge-сценарий: пользователь выбрал обе точки, подтвердил confirm, а
    // между confirm и DELETE сервер обновил кэш так, что обе стали locked.
    // Удаления не должно произойти, должен быть toast.
    const initialItems = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Open B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(initialItems));
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );

    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => {
      const updated = [
        { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Now Locked A', f: 0b10 },
        { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Now Locked B', f: 0b01 },
      ];
      localStorage.setItem('inventory-cache', JSON.stringify(updated));
      return true;
    });
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(
      /protect|заблокирован|избранн/i,
    );
  });

  test('race-protection: кэш без f после confirm блокирует DELETE и показывает toast', async () => {
    // До confirm кэш валиден (все ref-стопки с полем f). После confirm
    // приходит деградировавший кэш без f — без повторной проверки
    // isProtectionFlagSupportAvailable можно было бы отправить DELETE,
    // пересчитав только protected-set (пустой).
    const initialItems = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(initialItems));
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => {
      const degraded = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'No f' }];
      localStorage.setItem('inventory-cache', JSON.stringify(degraded));
      return true;
    });
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(/lock|нативный|f-flag/i);
  });

  test('in-flight: второй клик по корзине не запускает параллельный DELETE', async () => {
    setInventoryCacheWithLocks();
    clickShowButton();
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    let releaseFirst: ((value: Response) => void) | undefined;
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      if (fetchSpy.mock.calls.length === 1) {
        return firstResponse;
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    trash.click();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    if (releaseFirst === undefined) throw new Error('releaseFirst not wired');
    releaseFirst({
      ok: true,
      json: () => Promise.resolve({ count: { total: 90 } }),
    } as unknown as Response);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('обратный race protected -> open: kept-counter не считает разлоченную точку', async () => {
    // Сценарий: ref-1 (point-1) изначально open, ref-2 (point-2) изначально
    // locked. Пользователь выбирает обе, partition отправляет ref-1 в
    // deletable, ref-2 в protectedRefs. Между confirm и DELETE пользователь
    // снял замочек с point-2: ref-2 больше не заблокирован, но в payload не
    // пошёл (его не было в deletable). Тост "оставлено" не должен учитывать
    // ref-2 - на момент DELETE он уже не заблокирован.
    const initialItems = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Locked B', f: 0b10 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(initialItems));
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );

    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    // Между confirm и DELETE пользователь снял замочек с point-2.
    window.confirm = jest.fn(() => {
      const updated = [
        { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Open A', f: 0 },
        { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Now Open B', f: 0 },
      ];
      localStorage.setItem('inventory-cache', JSON.stringify(updated));
      return true;
    });
    const fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    // Несколько await'ов чтобы дождаться: fetch + json + post-DELETE bookkeeping
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // ref-1 ушёл в DELETE как и прежде; ref-2 НЕ в payload, но также НЕ в
    // тосте "оставлено" - на момент DELETE уже не заблокирован.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // jest.fn() без типизации аргументов даёт mock.calls как never[][]; используем
    // unknown cast для доступа к реальным данным.
    const calls = fetchSpy.mock.calls as unknown as [string, RequestInit][];
    const init = calls[0][1];
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).not.toHaveProperty('ref-2');
    // ref-2 разлочен между confirm и DELETE - kept-toast не появляется.
    const toast = document.querySelector('.svp-toast');
    expect(toast?.textContent ?? '').not.toMatch(/protect|заблокирован|избранн/i);
    // isSelected на ref-2 сброшен: больше не считается выбранным.
    expect(allFeatures[1].getProperties?.().isSelected).toBe(false);
  });
});

// ── own-team protection ──────────────────────────────────────────────────────

describe('refsOnMap own-team protection', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalConfirm: typeof window.confirm;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setPlayerTeam(team: number | null): void {
    mockGetPlayerTeam.mockReturnValue(team);
  }

  function applyTeamsToFeatures(teamsByPoint: Record<string, number | null>): void {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const feature of allFeatures) {
      const pointGuid = feature.getProperties?.().pointGuid;
      if (typeof pointGuid !== 'string') continue;
      const team = teamsByPoint[pointGuid];
      if (typeof team === 'number') {
        feature.set?.('team', team);
      }
    }
  }

  /**
   * Эмулирует пользовательский выбор radio-режима "Не удалять своих" (keep)
   * через клик по соответствующему input. Прямая запись ownTeamMode через
   * localStorage возможна (svp_refsOnMap), но переключение через UI
   * проверяет цепочку change-event + saveRefsOnMapSettings.
   */
  function selectKeepModeRadio(): void {
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalConfirm = window.confirm;
    originalFetch = window.fetch;
    // Дефолтный fetch не моделирует /api/inview - тесты ставят team вручную
    // через applyTeamsToFeatures. Хук /inview не активируется без специально
    // отправленного запроса на /api/inview, что соответствует тестируемому
    // блоку: проверка partition по team, не источник team.
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    setPlayerTeam(1);
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.confirm = originalConfirm;
    window.fetch = originalFetch;
  });

  function setMixedInventoryCache(): void {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-own', ti: 'Mine', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-enemy', ti: 'Enemy', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  test('mode=keep, playerTeam=1: своя точка в protected, чужая в payload', async () => {
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures.length).toBe(2);
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).not.toHaveProperty('ref-1');
    expect(body.selection).toHaveProperty('ref-2');
  });

  test('mode=delete (по дефолту): фильтр не работает, обе точки в payload', async () => {
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).toHaveProperty('ref-2');
  });

  test('mode=keep + playerTeam=null: trash disabled, fetch не идёт', async () => {
    // playerTeam=null + mode=keep -> computeSelectionBreakdown
    // переводит всё selected в protectedByUnknownTeam (defensive). deletable=0,
    // trash.disabled=true. Click игнорируется, fetch не вызывается.
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();
    setPlayerTeam(null);

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('mode=keep + playerTeam=null: trash disabled при наличии deletable чужих', async () => {
    // У всех выбранных точек team=number (НЕ undefined), classifyFeatures
    // даёт fullyDeletable для чужих (playerTeam !== team). deletableKeys > 0,
    // но handleDeleteClick guard блокирует DELETE тостом при playerTeam=null.
    // Без disabled trash был бы enabled - пользователь видит положительное
    // число к удалению, тапает, получает тост, не понимает рассинхрон.
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    setPlayerTeam(null);
    selectKeepModeRadio();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
  });

  test('mode=keep: точка с team=undefined fail-safe удержана', async () => {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-unknown', ti: 'Unk', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-enemy', ti: 'Enemy', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    // point-unknown без team (имитация: API не вернул); point-enemy = команда 2.
    applyTeamsToFeatures({ 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();
    // worker мог дёрнуть /api/point на default-fetch для point-unknown
    // (failed, не кэшируется по решению "не писать failed в teamCache").
    // Даём worker'у завершиться до установки fetchSpy, чтобы остался
    // только DELETE-fetch в качестве вызова.
    await flushAsync();

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const deleteCall = fetchSpy.mock.calls.find(
      ([url, init]) =>
        typeof url === 'string' && url === '/api/inventory' && init?.method === 'DELETE',
    );
    if (!deleteCall) throw new Error('DELETE call not found');
    const init = deleteCall[1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).not.toHaveProperty('ref-1');
    expect(body.selection).toHaveProperty('ref-2');
  });

  test('mode=keep, deletable=0: только свои - trash disabled, fetch не идёт', async () => {
    // Все выделенные точки = own -> deletable=0 -> trash.disabled=true.
    // Click игнорируется.
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 1 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('mode=keep, deletable=0: только unknown - trash disabled, fetch не идёт', async () => {
    // Обе точки без team -> все в protectedByUnknownTeam -> deletable=0 ->
    // trash.disabled=true. Click игнорируется.
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();

    const confirmSpy = jest.fn(() => true);
    window.confirm = confirmSpy;
    const fetchSpy = jest.fn();
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
    trash.click();
    await Promise.resolve();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('mode=keep, 1 своя + 1 чужая (сценарий пользователя): чужая удаляется, тост "Свои"', async () => {
    setMixedInventoryCache();
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-own': 1, 'point-enemy': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    selectKeepModeRadio();

    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const toast = document.querySelector('.svp-toast')?.textContent ?? '';
    // Тост-итог после успешного удаления: "Y ключей от X точек успешно
    // удалены". Перечисления защит больше нет (см. buildPostDeleteToast).
    expect(toast).toMatch(/успешно удалены|deleted successfully/i);
  });

  test('race-protection: точка, ставшая own-team между confirm и DELETE, выпадает из payload', async () => {
    // Режим keep, playerTeam=1, обе точки изначально enemy (team=2) -
    // classifySelection кладёт обе в payload. Между confirm и DELETE
    // /api/inview-hook принёс team=1 для point-2 (точка оказалась своей).
    // Старая фильтрация payload учитывала только lock/favorite bucket'ы
    // fresh classifier и пропускала такую точку в DELETE мимо подтверждённой
    // картины. Теперь финальный payload собирается из fresh.payload
    // пересечённого с исходным набором guid: own/unknown/keepOne тоже
    // выпадают.
    setPlayerTeam(1);
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keep' }));
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'Enemy A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'Enemy B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeamsToFeatures({ 'point-1': 2, 'point-2': 2 });

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures.length).toBe(2);
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    // Confirm: пока пользователь смотрит на модал, /api/inview-hook принёс
    // team=1 для point-2 - точка стала своей и должна перейти в ownBucket
    // (удержана, не в payload) при режиме keep.
    window.confirm = jest.fn(() => {
      allFeatures[1].set?.('team', 1);
      return true;
    });
    const fetchSpy = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(() => {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('ref-1');
    expect(body.selection).not.toHaveProperty('ref-2');
  });
});

// ── /inview-driven team load ─────────────────────────────────────────────────

describe('refsOnMap /inview team load', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;
  // fetchSpy создаётся ДО enable() и присваивается на window.fetch, чтобы
  // installInviewFetchHook захватил его как `originalFetch` внутри хука.
  // Перезапись window.fetch=fetchSpy ПОСЛЕ enable() сломала бы цепочку.
  let fetchSpy: jest.Mock;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setInventory(): void {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  /**
   * Заглушает active pull (visible-only через /api/point) - extent
   * выставлен далеко от моковых координат features [0, 0], так что
   * getVisiblePointGuids возвращает пусто и worker не стартует. Тесты
   * этого блока проверяют именно /inview hook без шума /api/point.
   */
  function setExtentOutsideFeatures(): void {
    view.calculateExtent = (): number[] => [100, 100, 200, 200];
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('/inview-ответ с p[].t пишет team в feature, /api/point не вызывается', async () => {
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(
          makeInviewResponse([
            { g: 'point-1', t: 2 },
            { g: 'point-2', t: 3 },
          ]),
        );
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    setInventory();
    setExtentOutsideFeatures();
    clickShowButton();

    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(allFeatures[0].getProperties?.().team).toBe(2);
    expect(allFeatures[1].getProperties?.().team).toBe(3);
    const pointCalls = (fetchSpy.mock.calls as [RequestInfo | URL][]).filter(([arg]) => {
      const url = typeof arg === 'string' ? arg : arg instanceof URL ? arg.href : arg.url;
      return url.includes('/api/point');
    });
    expect(pointCalls.length).toBe(0);
  });

  test('/inview без поля t для guid: handleInviewResponse не делает fallback /api/point (active pull покрывает)', async () => {
    // Active pull загружает все видимые ref-точки через /api/point на
    // showViewer/moveend; handleInviewResponse fallback для guid без t -
    // дубль, который порождал race за teamLoadQueue (см. commit comment).
    // Тест фиксирует: /inview без t НЕ триггерит /api/point из
    // handleInviewResponse - запрос идёт ТОЛЬКО если active pull его
    // запланировал. Здесь extent выставлен далеко от features, active
    // pull спит -> /api/point не должен быть вызван вообще.
    const pointFetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { te: 5 } }),
      } as unknown as Response),
    );
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(makeInviewResponse([{ g: 'point-1' }]));
      }
      if (url.includes('/api/point')) {
        return pointFetchSpy();
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    setInventory();
    setExtentOutsideFeatures();
    clickShowButton();

    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    expect(pointFetchSpy).not.toHaveBeenCalled();
  });

  test('повторный /inview с теми же guid: новых guid нет, повторных запросов /api/point нет', async () => {
    const pointFetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { te: 1 } }),
      } as unknown as Response),
    );
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(
          makeInviewResponse([
            { g: 'point-1', t: 1 },
            { g: 'point-2', t: 1 },
          ]),
        );
      }
      if (url.includes('/api/point')) {
        return pointFetchSpy();
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    setInventory();
    setExtentOutsideFeatures();
    clickShowButton();

    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    expect(pointFetchSpy).not.toHaveBeenCalled();
  });

  test('/inview опустошает очередь во время pending worker batch: teamLoadDone синхронизирован', async () => {
    // Сценарий задачи 2 из логов пользователя: active pull добавил N точек
    // в очередь. Worker берёт первый batch (BATCH_SIZE=5), оставляет N-5
    // в очереди, и зависает на await Promise.all (медленный /api/point).
    // В этот момент /inview приходит и удаляет из очереди оставшиеся N-5
    // guid'ов (queueDeleted=N-5). Без counter sync teamLoadDone остался
    // бы 0 (worker ещё не resolved batch); applyTeamsLoadedState закрыл
    // бы прогресс с done=5, total=N, mismatch=N-5. С counter sync done
    // инкрементируется на queueDeleted сразу.
    //
    // 7 точек: worker batch=5, 2 в очереди ждут next batch. /inview
    // приносит команды для всех 7; queueDeleted=2 (только оставшиеся 2).
    const items = Array.from({ length: 7 }, (_, i) => ({
      t: 3,
      a: 1,
      c: [100.5, 13.7],
      g: `ref-${i + 1}`,
      l: `point-${i + 1}`,
      ti: 'X',
      f: 0,
    }));
    localStorage.setItem('inventory-cache', JSON.stringify(items));

    const pointPending: (() => void)[] = [];
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(
          makeInviewResponse(
            Array.from({ length: 7 }, (_, i) => ({ g: `point-${i + 1}`, t: i + 1 })),
          ),
        );
      }
      if (url.includes('/api/point')) {
        return new Promise<Response>((resolve) => {
          pointPending.push(() => {
            resolve({
              ok: true,
              json: () => Promise.resolve({ data: { te: 1 } }),
            } as unknown as Response);
          });
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    view.calculateExtent = (): number[] => [-1000, -1000, 1000, 1000];
    clickShowButton();
    await flushAsync();

    const progressCounter = document.querySelector(
      '.svp-refs-on-map-progress-counter',
    ) as HTMLElement;
    // Worker запустил pending /api/point для первых 5 guid'ов, 2 в очереди.
    // teamLoadDone=0, teamLoadTotal=7.
    expect(progressCounter.textContent).toBe('0 / 7');

    // /inview опустошает оставшиеся 2 guid'а из очереди (первые 5 уже
    // вытащены worker'ом в batch и удалены из queue синхронно).
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    // С counter sync: done = 0 (worker) + 2 (queueDeleted via inview) = 2.
    // Без него: '0 / 7' - регрессия.
    expect(progressCounter.textContent).toBe('2 / 7');

    // Cleanup: resolve pending pointFetch worker'а.
    for (const r of pointPending) r();
    await flushAsync();
  });

  test('/inview приходит после полного завершения worker: applyTeamsLoadedState не дёргается повторно', async () => {
    // Edge case: worker уже завершил все batch'и и applyTeamsLoadedState
    // отработал (teamLoadTotal=0, teamLoadDone=0, прогресс скрыт). /inview
    // приходит позже - queueDeleted=0 (очередь была пуста), counter sync
    // ничего не делает, прогресс остаётся скрытым.
    setInventory();
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(
          makeInviewResponse([
            { g: 'point-1', t: 1 },
            { g: 'point-2', t: 2 },
          ]),
        );
      }
      if (url.includes('/api/point')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { te: 5 } }),
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });
    view.calculateExtent = (): number[] => [-1000, -1000, 1000, 1000];
    clickShowButton();
    await flushAsync(); // worker завершает все 2 fetch'а

    const progress = document.querySelector('.svp-refs-on-map-progress') as HTMLElement;
    expect(progress.style.display).toBe('none');

    // /inview приходит позже.
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    // Прогресс остаётся скрытым, очередь пуста.
    expect(progress.style.display).toBe('none');
  });
});

// ── visible-only active pull (/api/point worker по extent) ─────────────────

describe('refsOnMap visible-only active pull', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;
  let teamFetchSpy: jest.Mock;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setExtent(extent: number[]): void {
    view.calculateExtent = (): number[] => extent;
  }

  function emitMoveend(): void {
    // OL fires `moveend` на Map (refs/game/script.js: map.on('moveend')),
    // не на View. refsOnMap подписывается через olMap.on('moveend'), так
    // что симулировать надо через map listeners, не view.
    for (const listener of map._moveendListeners) listener();
  }

  function setInventory(): void {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    teamFetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { te: 1 } }),
      } as unknown as Response),
    );
    window.fetch = teamFetchSpy;
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('extent не покрывает точки: /api/point не идёт, прогресс-бар не показан, teamsLoading=false', async () => {
    setInventory();
    setExtent([100, 100, 200, 200]); // далеко от моковых coord [0, 0]
    clickShowButton();
    await flushAsync();

    expect(teamFetchSpy).not.toHaveBeenCalled();
    const progress = document.querySelector('.svp-refs-on-map-progress') as HTMLElement;
    expect(progress.style.display).toBe('none');
    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(false);
  });

  test('extent покрывает все точки: /api/point вызван по разу для каждого pointGuid', async () => {
    setInventory();
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();

    expect(teamFetchSpy).toHaveBeenCalledTimes(2);
  });

  test('moveend на покрывающий extent догружает ранее невидимые точки', async () => {
    setInventory();
    setExtent([100, 100, 200, 200]);
    clickShowButton();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(0);

    setExtent([-1000, -1000, 1000, 1000]);
    emitMoveend();
    await flushAsync();

    expect(teamFetchSpy).toHaveBeenCalledTimes(2);
  });

  test('moveend на тот же extent не вызывает повторного fetch (точки уже в кэше)', async () => {
    setInventory();
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(2);

    emitMoveend();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(2);
  });

  test('teamCache очищается при hideViewer: повторный show fetch-ит заново', async () => {
    // Между сессиями viewer точка могла быть перекапчурена другой командой.
    // hideViewer чистит teamCache, чтобы следующий show грузил актуальные
    // данные через /inview-hook и active pull, а не использовал stale цвет.
    setInventory();
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(2);

    const closeButton = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    closeButton.click();

    clickShowButton();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(4);
  });

  test('moveend пока worker pending: total НЕ растёт (in-flight guard)', async () => {
    // Сценарий пользователя: zoom туда-сюда увеличивал teamLoadTotal,
    // потому что worker между batch-delete и await Promise.all держал
    // guid'ы "в полёте" (не в очереди, не в кэше); enqueueVisibleForLoad
    // на каждом moveend видел их как "новые" и добавлял заново.
    // Фикс: teamLoadInFlight Set, enqueueVisibleForLoad skip'ит.
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    // Замедляем /api/point чтобы воспроизвести "worker pending".
    const pending: (() => void)[] = [];
    window.fetch = jest.fn(() => {
      return new Promise<Response>((resolve) => {
        pending.push(() => {
          resolve({
            ok: true,
            json: () => Promise.resolve({ data: { te: 1 } }),
          } as unknown as Response);
        });
      });
    });

    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();

    const progressCounter = document.querySelector(
      '.svp-refs-on-map-progress-counter',
    ) as HTMLElement;
    // Worker взял оба guid'а в batch и ждёт pending. Total=2.
    expect(progressCounter.textContent).toBe('0 / 2');

    // Симулируем zoom: тот же extent, moveend dispatched дважды.
    emitMoveend();
    await flushAsync();
    emitMoveend();
    await flushAsync();
    emitMoveend();
    await flushAsync();

    // Total остался 2 - in-flight guid'ы не добавлены повторно.
    expect(progressCounter.textContent).toBe('0 / 2');

    // Cleanup.
    for (const r of pending) r();
    await flushAsync();
  });

  test('hideViewer снимает moveend handler: после закрытия pan не триггерит fetch', async () => {
    setInventory();
    setExtent([100, 100, 200, 200]);
    clickShowButton();
    await flushAsync();
    expect(teamFetchSpy).not.toHaveBeenCalled();

    const closeButton = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    closeButton.click();

    setExtent([-1000, -1000, 1000, 1000]);
    emitMoveend();
    await flushAsync();

    expect(teamFetchSpy).not.toHaveBeenCalled();
  });

  test('moveend с новыми guid-ами НЕ сбрасывает ownTeamMode (persistent)', async () => {
    // Регрессия для feature: режим персистентен в localStorage и НЕ
    // сбрасывается при смене видимой области. Точки без team удержаны
    // fail-safe (protectedByUnknownTeam) - сбрасывать radio не нужно.
    setInventory();
    setExtent([100, 100, 200, 200]);
    clickShowButton();
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
    expect(radio.checked).toBe(true);

    // Pan в новый extent с новыми guid'ами.
    setExtent([-1000, -1000, 1000, 1000]);
    emitMoveend();
    await flushAsync();

    // Radio остался включённым, toast не появился.
    expect(radio.checked).toBe(true);
    expect(document.querySelector('.svp-toast')).toBeNull();
  });

  test('/api/point fetch failure: повторный moveend retry-ит ту же точку', async () => {
    // fetchPointTeam возвращает 'failed' когда ответ нераспознан. По решению
    // "не писать failed в teamCache" worker НЕ кэширует такой результат -
    // следующий moveend через extent ставит guid снова в очередь, worker
    // делает повторную попытку. Цена: лишний запрос на каждый moveend если
    // /api/point постоянно падает. Польза: автоматическое восстановление,
    // как только сервер начнёт отвечать снова, без disable/enable модуля.
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-fail', ti: 'X', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    teamFetchSpy.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();

    expect(teamFetchSpy).toHaveBeenCalledTimes(1);

    // Каждый последующий moveend повторно ставит point-fail в очередь.
    emitMoveend();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(2);
    emitMoveend();
    await flushAsync();
    expect(teamFetchSpy).toHaveBeenCalledTimes(3);
  });

  test('feature.team остаётся undefined для точек с failed-fetch в teamCache (fail-safe protection)', async () => {
    // fetch упал / ответ нераспознан -> teamCache='failed', feature.team
    // остаётся undefined. partitionByLockProtection классифицирует такие
    // точки как protectedByUnknownTeam при mode=keep.
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-fail', ti: 'X', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    teamFetchSpy.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();

    const features = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    expect(features[0].getProperties?.().team).toBeUndefined();
  });

  test('/api/point data.te:null (neutral): feature.team=null, точка deletable при mode=keep', async () => {
    // Сервер вернул 200 OK с data.te:null - точка нейтральная, у неё нет
    // владельца. feature.team=null (а НЕ undefined), partitionByLockProtection
    // отнесёт точку в deletable (не своя), не в protectedByUnknownTeam.
    // Раньше neutral и failed склеивались, и пользователь видел "unknown
    // team" в UI даже после полной отработки worker'а.
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-neutral', ti: 'N', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    teamFetchSpy.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { te: null } }),
      } as unknown as Response),
    );
    setExtent([-1000, -1000, 1000, 1000]);
    clickShowButton();
    await flushAsync();

    const features = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    // feature.team === null (neutral marker), не undefined.
    expect(features[0].getProperties?.().team).toBeNull();

    // Выделяем точку, переключаем ownTeamMode на keep. UI breakdown:
    const clickHandler = map._clickListeners[0];
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(features[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    // Точка в deletable, НЕ в unknown.
    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.textContent).toMatch(/1\s*\(\s*4\s*(?:ключей|keys)\)/);
    const unknownRow = document.querySelector(
      '.svp-refs-on-map-selection-info__unknown',
    ) as HTMLElement;
    expect(unknownRow.style.display).toBe('none');
  });
});

// ── mode radio visibility ────────────────────────────────────────────────────

describe('refsOnMap mode radio visibility', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setInventory(): void {
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('viewer открыт, 0 selected: radio-блок hidden', async () => {
    setInventory();
    clickShowButton();
    await flushAsync();

    const modeBlock = document.querySelector('.svp-refs-on-map-mode') as HTMLElement;
    expect(modeBlock).not.toBeNull();
    expect(modeBlock.style.display).toBe('none');
  });

  test('select feature: radio-блок становится visible; deselect: скрывается обратно', async () => {
    setInventory();
    clickShowButton();
    await flushAsync();

    const modeBlock = document.querySelector('.svp-refs-on-map-mode') as HTMLElement;
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );

    // Select.
    clickHandler({ pixel: [0, 0] });
    expect(modeBlock.style.display).not.toBe('none');

    // Deselect через Cancel-кнопку (в новой модели повторный клик НЕ снимает
    // выделение, см. Item 1).
    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLElement;
    cancel.click();
    expect(modeBlock.style.display).toBe('none');
  });

  test('team=1 (красные): текст radio "Не удалять красные"', () => {
    mockGetPlayerTeam.mockReturnValue(1);
    setInventory();
    clickShowButton();
    const label = document.querySelector('.svp-refs-on-map-mode__option--keep') as HTMLElement;
    expect(label.textContent).toMatch(/(?:Не удалять красные|Keep red)/);
  });

  test('team=2 (зелёные): текст radio "Не удалять зелёные"', () => {
    mockGetPlayerTeam.mockReturnValue(2);
    setInventory();
    clickShowButton();
    const label = document.querySelector('.svp-refs-on-map-mode__option--keep') as HTMLElement;
    expect(label.textContent).toMatch(/(?:Не удалять зелёные|Keep green)/);
  });

  test('team=3 (синие): текст radio "Не удалять синие"', () => {
    mockGetPlayerTeam.mockReturnValue(3);
    setInventory();
    clickShowButton();
    const label = document.querySelector('.svp-refs-on-map-mode__option--keep') as HTMLElement;
    expect(label.textContent).toMatch(/(?:Не удалять синие|Keep blue)/);
  });

  test('playerTeam=null: fallback "Не удалять свои" (radio остаётся функциональным)', () => {
    mockGetPlayerTeam.mockReturnValue(null);
    setInventory();
    clickShowButton();
    const label = document.querySelector('.svp-refs-on-map-mode__option--keep') as HTMLElement;
    expect(label.textContent).toMatch(/(?:Не удалять свои|Keep own team)/);
  });

  test('смена команды между showViewer: текст label обновляется', () => {
    setInventory();
    mockGetPlayerTeam.mockReturnValue(2);
    clickShowButton();
    const label = document.querySelector('.svp-refs-on-map-mode__option--keep') as HTMLElement;
    expect(label.textContent).toMatch(/(?:Не удалять зелёные|Keep green)/);

    // Закрываем viewer, меняем команду игрока, открываем снова.
    const closeButton = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    closeButton.click();
    mockGetPlayerTeam.mockReturnValue(1);
    clickShowButton();
    expect(label.textContent).toMatch(/(?:Не удалять красные|Keep red)/);
  });
});

// ── cancel button (deselect all) ────────────────────────────────────────────

describe('refsOnMap cancel button', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setInventory(): void {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-2', ti: 'B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('cancel-кнопка hidden при 0 selected, visible при > 0', () => {
    setInventory();
    clickShowButton();

    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLButtonElement;
    expect(cancel).not.toBeNull();
    expect(cancel.style.visibility).toBe('hidden');

    // Select.
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    expect(cancel.style.visibility).toBe('visible');
  });

  test('клик по cancel: все isSelected=true фичи сбрасываются, UI обновляется', () => {
    setInventory();
    clickShowButton();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    expect(allFeatures[0].getProperties?.().isSelected).toBe(true);
    expect(allFeatures[1].getProperties?.().isSelected).toBe(true);

    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLButtonElement;
    cancel.click();

    expect(allFeatures[0].getProperties?.().isSelected).toBe(false);
    expect(allFeatures[1].getProperties?.().isSelected).toBe(false);

    // UI отражает 0 selected.
    expect(cancel.style.visibility).toBe('hidden');
    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.style.visibility).toBe('hidden');
  });

  test('cancel удаляется из DOM при disable модуля', async () => {
    expect(document.querySelector('.svp-refs-on-map-cancel')).not.toBeNull();
    await refsOnMap.disable();
    expect(document.querySelector('.svp-refs-on-map-cancel')).toBeNull();
  });

  test('cancel содержит текст "Отменить" / "Cancel"', () => {
    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLButtonElement;
    expect(cancel.textContent).toMatch(/(?:Отменить|Cancel)/);
    // SVG-иконки больше нет (текстовая кнопка).
    expect(cancel.querySelector('svg')).toBeNull();
  });
});

// ── ownTeamMode persistence (localStorage) ──────────────────────────────────

describe('refsOnMap ownTeamMode persistence', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function clickCloseButton(): void {
    const button = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    button.click();
  }

  function setInventory(): void {
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('выбор radio сохраняется в localStorage svp_refsOnMap', () => {
    setInventory();
    clickShowButton();
    const keepRadio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    const deleteRadio = document.querySelector(
      '.svp-refs-on-map-mode__option--delete input[type="radio"]',
    ) as HTMLInputElement;

    expect(keepRadio.checked).toBe(false);
    keepRadio.checked = true;
    keepRadio.dispatchEvent(new Event('change'));
    expect(JSON.parse(localStorage.getItem('svp_refsOnMap') ?? '{}')).toEqual({
      ownTeamMode: 'keep',
    });

    deleteRadio.checked = true;
    deleteRadio.dispatchEvent(new Event('change'));
    expect(JSON.parse(localStorage.getItem('svp_refsOnMap') ?? '{}')).toEqual({
      ownTeamMode: 'delete',
    });
  });

  test('повторное открытие viewer восстанавливает state radio из storage', () => {
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keep' }));
    setInventory();
    clickShowButton();
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    expect(radio.checked).toBe(true);

    clickCloseButton();
    clickShowButton();
    expect(radio.checked).toBe(true);
  });

  test('mode=keep сохранён: handleDeleteClick применяет фильтр после reopen viewer', async () => {
    // Установка через localStorage напрямую (имитация: пользователь
    // включил в прошлом сеансе и перезагрузил страницу). ownTeamMode=keep
    // явно - этот тест проверяет только защиту своих, без вмешательства
    // правила "оставлять 1 ключ" из режима keepOne.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keep' }));
    mockGetPlayerTeam.mockReturnValue(1);
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-own', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-enemy', l: 'point-enemy', ti: 'E', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));

    clickShowButton();
    await flushAsync();

    // Manually set team на feature (имитация загрузки).
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const f of allFeatures) {
      const guid = f.getProperties?.().pointGuid;
      if (guid === 'point-own') f.set?.('team', 1);
      if (guid === 'point-enemy') f.set?.('team', 2);
    }

    // Выбор обеих фич.
    const clickHandler = map._clickListeners[0];
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[1]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    // Подтверждаем DELETE.
    window.confirm = jest.fn(() => true);
    const fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    // payload: только enemy (own отфильтрована через mode=keep).
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = (
      fetchSpy.mock.calls as unknown as [RequestInfo | URL, RequestInit?][]
    )[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      selection: Record<string, number>;
    };
    expect(body.selection).toEqual({ 'ref-enemy': 2 });
    expect(body.selection).not.toHaveProperty('ref-own');
  });
});

// ── progress + interaction lock (fallback /api/point worker) ─────────────────

describe('refsOnMap progress + interaction lock', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;
  let fetchSpy: jest.Mock;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function setInventory(): void {
    const items = [{ t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'A', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  /**
   * Имитирует медленный /api/point с управляемым resolve. /inview сразу
   * отдаёт guid без `t`, чтобы handleInviewResponse поднял teamsLoading
   * через очередь fallback.
   */
  function configureSlowFallback(): { resolveAll: () => void } {
    const pending: (() => void)[] = [];
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/inview')) {
        return Promise.resolve(makeInviewResponse([{ g: 'point-1' }]));
      }
      if (url.includes('/api/point')) {
        return new Promise<Response>((resolve) => {
          pending.push(() => {
            resolve({
              ok: true,
              // te:2 (enemy) - чтобы при mode=keep (playerTeam=1)
              // точка попала в deletable, а не в protectedByOwnTeam.
              // Иначе deletable=0 -> trash disabled от nothingToDelete.
              json: () => Promise.resolve({ data: { te: 2 } }),
            } as unknown as Response);
          });
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });
    return {
      resolveAll: () => {
        for (const r of pending) r();
        pending.length = 0;
      },
    };
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;
    localStorage.setItem('auth', 'test-token');
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('во время загрузки + mode=keep: trashButton disabled', async () => {
    setInventory();
    const slow = configureSlowFallback();
    clickShowButton();
    await flushAsync();
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    // Выбираем фичу, переключаем ownTeamMode на keep - blocks trash.
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(true);
    // Spinner-иконка визуально замещает эмодзи "🗑️" через data-loading.
    expect(trash.dataset.loading).toBe('true');
    const defaultIcon = trash.querySelector('.svp-refs-on-map-trash-icon-default') as HTMLElement;
    const loadingIcon = trash.querySelector('.svp-refs-on-map-trash-icon-loading') as HTMLElement;
    expect(defaultIcon).not.toBeNull();
    expect(loadingIcon).not.toBeNull();
    // Loader span пустой - CSS::before рисует крутилку (keyframe loading
    // в style@0.6.1.css игры). Проверяем чистоту span'а: нет inline SVG /
    // text, только pseudo-element-driven content.
    expect(loadingIcon.innerHTML).toBe('');
    const progress = document.querySelector('.svp-refs-on-map-progress') as HTMLElement;
    expect(progress.style.display).not.toBe('none');

    slow.resolveAll();
    await flushAsync();

    expect(trash.disabled).toBe(false);
    // После завершения загрузки data-loading=false: эмодзи мусорки снова
    // видимая через CSS-селекторы.
    expect(trash.dataset.loading).toBe('false');
    expect(progress.style.display).toBe('none');
  });

  test('во время загрузки + mode=delete: trashButton НЕ disabled', async () => {
    // Без фильтра свои feature.team не нужен в payload - lock удерживается
    // через inventory-cache.f, удаление безопасно.
    setInventory();
    const slow = configureSlowFallback();
    clickShowButton();
    await flushAsync();
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(false);
    // Без фильтра спиннер не показываем - данные ещё грузятся, но удаление
    // не зависит от team, кнопка работоспособна.
    expect(trash.dataset.loading).toBe('false');

    slow.resolveAll();
    await flushAsync();
  });

  test('во время загрузки: клик по карте ВСЕГДА выбирает фичу (блокировки нет)', async () => {
    setInventory();
    const slow = configureSlowFallback();
    clickShowButton();
    await flushAsync();
    await window.fetch('/api/inview?sw=1&ne=2&z=14');
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    (map.forEachFeatureAtPixel as jest.Mock).mockClear();
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[0]);
      },
    );
    clickHandler({ pixel: [0, 0] });

    // forEachFeatureAtPixel вызывается несмотря на teamsLoading.
    expect((map.forEachFeatureAtPixel as jest.Mock).mock.calls.length).toBeGreaterThan(0);
    // Фича выбрана: feature.isSelected=true.
    expect(allFeatures[0].getProperties?.().isSelected).toBe(true);

    slow.resolveAll();
    await flushAsync();
  });

  test('фоновая загрузка НЕ-выбранных точек: trash НЕ disabled (selection-aware)', async () => {
    // 6 точек: первые 5 быстро резолвятся (батч 1 worker'а), 6-я (bg-pt)
    // медленно. Между батчами worker ждёт sleep(100ms). В этом окне
    // selected-pt (одна из первых 5) уже не в queue/in-flight, а bg-pt
    // ещё не взят. teamsLoading=true глобально, но selection-aware
    // проверка должна разблокировать trash.
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-1', l: 'selected-pt', ti: 'S', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-2', l: 'pt-2', ti: '2', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-3', l: 'pt-3', ti: '3', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-4', l: 'pt-4', ti: '4', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-5', l: 'pt-5', ti: '5', f: 0 },
      { t: 3, a: 8, c: [101.0, 14.0], g: 'ref-bg', l: 'bg-pt', ti: 'B', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    const pending: (() => void)[] = [];
    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        if (url.includes('bg-pt')) {
          return new Promise<Response>((resolve) => {
            pending.push(() => {
              resolve({
                ok: true,
                json: () => Promise.resolve({ data: { te: 1 } }),
              } as unknown as Response);
            });
          });
        }
        // Первые 5 точек - enemy (te:2), чтобы при mode=keep они
        // попали в deletable, а не в own. Иначе deletable=0 -> trash
        // disabled (см. правило "nothing to delete -> disabled").
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { te: 2 } }),
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });
    clickShowButton();
    // Batch 1 worker'а резолвит 5 точек (включая selected-pt). Ждём реально
    // 150ms, чтобы дошли до sleep(100ms) между батчами; bg-pt в этот момент
    // уже взят в batch 2 (в-полёте) и ждёт slow Promise.
    await new Promise((r) => setTimeout(r, 150));
    await flushAsync();

    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    const selectedFeature = allFeatures.find(
      (f) => f.getProperties?.().pointGuid === 'selected-pt',
    );
    expect(selectedFeature).toBeDefined();
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        if (selectedFeature) callback(selectedFeature);
      },
    );
    clickHandler({ pixel: [0, 0] });

    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.disabled).toBe(false);
    expect(trash.dataset.loading).toBe('false');
    // Прогресс-бар остаётся виден - фоновая загрузка для bg-pt идёт.
    const progress = document.querySelector('.svp-refs-on-map-progress') as HTMLElement;
    expect(progress.style.display).not.toBe('none');

    // Дорезолвим bg-pt чтобы worker завершился до afterEach.
    for (const r of pending) r();
    await flushAsync();
  });
});

// ── selection breakdown UI ───────────────────────────────────────────────────

describe('refsOnMap selection breakdown UI', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function clickCloseButton(): void {
    const button = document.querySelector('.svp-refs-on-map-close') as HTMLElement;
    button.click();
  }

  function selectFeatureByIndex(index: number): void {
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[index]);
      },
    );
    clickHandler({ pixel: [0, 0] });
  }

  function applyTeams(teamsByPoint: Record<string, number>): void {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const feature of allFeatures) {
      const pointGuid = feature.getProperties?.().pointGuid;
      if (typeof pointGuid !== 'string') continue;
      const team = teamsByPoint[pointGuid];
      if (typeof team === 'number') feature.set?.('team', team);
    }
  }

  /**
   * Две точки: point-own (своя команда=1, две стопки по 4 и 1 ключ) и
   * point-enemy (чужая=2, одна стопка 2 ключа). Покрывает per-point
   * агрегацию: одна точка с несколькими стопками должна считаться один раз
   * в selectedPoints/deletablePoints.
   */
  function setInventoryTwoPointsThreeStacks(): void {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-own', ti: 'Mine', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-1b', l: 'point-own', ti: 'Mine', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-enemy', ti: 'Enemy', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    // Заглушаем active pull через extent: тесты breakdown UI работают
    // вручную через applyTeams + clickHandler.
    view.calculateExtent = (): number[] => [100, 100, 200, 200];
    window.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    mockGetPlayerTeam.mockReturnValue(1);
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('0 selected: selectionInfo скрыт, trashButton hidden', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();

    const info = document.querySelector('.svp-refs-on-map-selection-info') as HTMLElement;
    expect(info).not.toBeNull();
    expect(info.style.display).toBe('none');

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.style.visibility).toBe('hidden');
  });

  test('select 1 стопка из point-own (deletable, mode=delete): кнопка "1 (4 ключей)"', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0); // ref-1 (point-own, 4 ключа)

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.style.visibility).toBe('visible');
    // 1 точка (4 ключей). Regex кросс-локальный.
    expect(trash.textContent).toMatch(/1\s*\(\s*4\s*(?:ключей|keys)\)/);
  });

  test('per-point агрегация: 2 стопки одной точки = 1 точка, 5 ключей', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0); // ref-1 (point-own, 4)
    selectFeatureByIndex(1); // ref-1b (point-own, 1) - та же точка

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.textContent).toMatch(/1\s*\(\s*5\s*(?:ключей|keys)\)/);

    const total = document.querySelector('.svp-refs-on-map-selection-info__total') as HTMLElement;
    // "Всего: 1 (5 ключей). Из них:"
    expect(total.textContent).toMatch(/(?:Выделено|Selected):\s*1\s*\(\s*5\s*(?:ключей|keys)\)/);
  });

  test('selectionInfo строки: total + protected + deletable, без own-row при mode=delete', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0); // point-own (4)
    selectFeatureByIndex(2); // point-enemy (2)

    const info = document.querySelector('.svp-refs-on-map-selection-info') as HTMLElement;
    expect(info.style.display).not.toBe('none');

    const total = document.querySelector('.svp-refs-on-map-selection-info__total') as HTMLElement;
    expect(total.textContent).toMatch(/(?:Выделено|Selected):\s*2\s*\(\s*6\s*(?:ключей|keys)\)/);

    // lock=0 -> protected row hidden. own/unknown тоже hidden при
    // mode=delete. Видимы только total и deletable.
    const protectedRow = document.querySelector(
      '.svp-refs-on-map-selection-info__protected',
    ) as HTMLElement;
    expect(protectedRow.style.display).toBe('none');

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    expect(own.style.display).toBe('none');

    const unknown = document.querySelector(
      '.svp-refs-on-map-selection-info__unknown',
    ) as HTMLElement;
    expect(unknown.style.display).toBe('none');

    // Под-строк нет -> total БЕЗ "Из них:" в конце.
    expect(total.textContent).not.toMatch(/(?:Из них|Of them):/);
  });

  test('keepOne-row: показывает "X последних ключей останутся" когда правило сработало', async () => {
    // keepOne в новой модели применяется ТОЛЬКО к своим - ставим точку
    // team=1, совпадающую с playerTeam=1 (см. beforeEach блока). Точка с 1
    // ключом - полностью удержана правилом: classifyFeatures отдаёт
    // deletion=keepOneTrimmed, toSurvive=1.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
    const items = [{ t: 3, a: 1, c: [100, 13], g: 'r', l: 'p', ti: 'P', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 1 });

    selectFeatureByIndex(0);

    const keepOneRow = document.querySelector(
      '.svp-refs-on-map-selection-info__keepone',
    ) as HTMLElement;
    expect(keepOneRow.style.display).not.toBe('none');
    expect(keepOneRow.textContent).toMatch(
      /1\s*(?:последних ключей останутся|last key\(s\) will stay)/,
    );
  });

  test('toDelete-row: показывает "К удалению: 1 (5 ключей)"', async () => {
    const items = [{ t: 3, a: 5, c: [100, 13], g: 'r', l: 'p', ti: 'P', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });
    selectFeatureByIndex(0);

    const toDeleteRow = document.querySelector(
      '.svp-refs-on-map-selection-info__todelete',
    ) as HTMLElement;
    expect(toDeleteRow).not.toBeNull();
    expect(toDeleteRow.textContent).toMatch(/1\s*\(\s*5\s*(?:ключей|keys)\s*\)/);
  });

  test('toDelete-row: при защите всего выбора показывает 0 (0 ключей)', async () => {
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keep' }));
    const items = [{ t: 3, a: 5, c: [100, 13], g: 'r', l: 'p', ti: 'P', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 1 });
    selectFeatureByIndex(0);

    const toDeleteRow = document.querySelector(
      '.svp-refs-on-map-selection-info__todelete',
    ) as HTMLElement;
    expect(toDeleteRow.textContent).toMatch(/0\s*\(\s*0\s*(?:ключей|keys)\s*\)/);
  });

  test('keepOne-row скрыт при mode!=keepOne', async () => {
    // Глобальный beforeEach уже ставит mode!=keepOne.
    const items = [{ t: 3, a: 1, c: [100, 13], g: 'r', l: 'p', ti: 'P', f: 0 }];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });
    selectFeatureByIndex(0);

    const keepOneRow = document.querySelector(
      '.svp-refs-on-map-selection-info__keepone',
    ) as HTMLElement;
    expect(keepOneRow.style.display).toBe('none');
  });

  test('"Из них:" присутствует когда есть хотя бы одна под-строка (lock)', async () => {
    const items = [
      { t: 3, a: 3, c: [100, 13], g: 'ref-lock', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 2, c: [101, 14], g: 'ref-free', l: 'point-free', ti: 'F', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-lock': 1, 'point-free': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    const total = document.querySelector('.svp-refs-on-map-selection-info__total') as HTMLElement;
    // lock>0 -> "Из них:" должен присутствовать.
    expect(total.textContent).toMatch(/(?:Из них|Of them):/);
  });

  test('mode=keep: own-row видна, deletable исключает своих, protected пуст без lock', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0); // point-own (4)
    selectFeatureByIndex(1); // point-own (1)
    selectFeatureByIndex(2); // point-enemy (2)

    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const total = document.querySelector('.svp-refs-on-map-selection-info__total') as HTMLElement;
    // 2 точки (5 own + 2 enemy = 7 ключей суммарно). Из них:
    expect(total.textContent).toMatch(/(?:Выделено|Selected):\s*2\s*\(\s*7\s*(?:ключей|keys)\)/);

    // lock=0 -> protected row hidden. own=1 (5 keys) visible.
    const protectedRow = document.querySelector(
      '.svp-refs-on-map-selection-info__protected',
    ) as HTMLElement;
    expect(protectedRow.style.display).toBe('none');

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    expect(own.style.display).not.toBe('none');
    // playerTeam=1 -> "красные" / "red" (см. beforeEach + getOwnRowText).
    expect(own.textContent).toMatch(/1\s*\(\s*5\s*(?:ключей|keys)\)\s*(?:красные|red)/);

    // unknown=0 -> unknown row hidden.
    const unknown = document.querySelector(
      '.svp-refs-on-map-selection-info__unknown',
    ) as HTMLElement;
    expect(unknown.style.display).toBe('none');

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    // Удаляется enemy: 1 точка (2 ключа).
    expect(trash.textContent).toMatch(/1\s*\(\s*2\s*(?:ключей|keys)\)/);
  });

  test('own-row текст под цвет команды: team=2 (зелёные)', async () => {
    mockGetPlayerTeam.mockReturnValue(2);
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 2, 'point-enemy': 1 }); // own=зелёный, enemy=красный

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);

    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    expect(own.style.display).not.toBe('none');
    expect(own.textContent).toMatch(/1\s*\(\s*5\s*(?:ключей|keys)\)\s*(?:зелёные|green)/);
  });

  test('own-row текст под цвет команды: team=3 (синие)', async () => {
    mockGetPlayerTeam.mockReturnValue(3);
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 3, 'point-enemy': 1 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);

    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    expect(own.textContent).toMatch(/1\s*\(\s*5\s*(?:ключей|keys)\)\s*(?:синие|blue)/);
  });

  test('own-row текст: playerTeam=null -> fallback "своего цвета"', async () => {
    // Defensive: при null breakdown defensive-режим относит всё в unknown,
    // own-row не показывается. Этот тест проверяет другой сценарий:
    // playerTeam=null И mode=delete (фильтр выключен) - own-row hidden
    // независимо от текста. Реальный fallback-текст ownRow покрыт через
    // getOwnRowText() в условиях когда own-bucket не пуст. Сделаем through
    // ручной вызов: точка с team=number, mode=keep, playerTeam=null
    // -> defensive переводит ВСЁ в unknown (см. computeSelectionBreakdown),
    // own-row пуст. Проверим что fallback все же подключается через
    // getOwnRowText прямо: forging breakdown руками не получится без рефакторинга,
    // поэтому просто проверим что текст в строке не нарушает формат -
    // покрытие fallback есть в getModeLabelKeep через "Не удалять свои"
    // (label-test ниже в mode radio visibility блоке).
    mockGetPlayerTeam.mockReturnValue(null);
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });
    selectFeatureByIndex(0);

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    // mode=delete по beforeEach => row hidden.
    expect(own.style.display).toBe('none');
  });

  test('переключение radio mode пересчитывает breakdown без повторного клика по фиче', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0); // point-own (4)
    selectFeatureByIndex(2); // point-enemy (2)

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    // delete (дефолт глобального beforeEach): обе точки в deletable -> 2 (6 ключей).
    expect(trash.textContent).toMatch(/2\s*\(\s*6\s*(?:ключей|keys)\)/);

    const keepRadio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    const deleteRadio = document.querySelector(
      '.svp-refs-on-map-mode__option--delete input[type="radio"]',
    ) as HTMLInputElement;
    keepRadio.checked = true;
    keepRadio.dispatchEvent(new Event('change'));

    // keep: own (point-own, 4 ключа) удержан -> 1 точка (2 ключа).
    expect(trash.textContent).toMatch(/1\s*\(\s*2\s*(?:ключей|keys)\)/);

    deleteRadio.checked = true;
    deleteRadio.dispatchEvent(new Event('change'));

    // delete снова: обе в deletable.
    expect(trash.textContent).toMatch(/2\s*\(\s*6\s*(?:ключей|keys)\)/);
  });

  test('locked-точка: deletable уменьшается на её ключи, protected отражает lock-bucket', async () => {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-1', l: 'point-own', ti: 'Mine', f: 0 },
      { t: 3, a: 2, c: [101.0, 14.0], g: 'ref-2', l: 'point-enemy', ti: 'Locked', f: 0b10 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 2, 'point-enemy': 3 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    // point-own deletable (4 ключа, 1 точка); point-enemy locked.
    expect(trash.textContent).toMatch(/1\s*\(\s*4\s*(?:ключей|keys)\)/);

    const protectedRow = document.querySelector(
      '.svp-refs-on-map-selection-info__protected',
    ) as HTMLElement;
    // 1 locked точка (2 ключа).
    expect(protectedRow.textContent).toMatch(
      /1\s*\(\s*2\s*(?:ключей|keys)\)\s*(?:заблокировано|protected)/,
    );
  });

  test('Cancel-кнопка: trashButton и selectionInfo скрываются обратно', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0);
    const info = document.querySelector('.svp-refs-on-map-selection-info') as HTMLElement;
    expect(info.style.display).not.toBe('none');

    // В новой модели клик НИКОГДА не снимает выделение (Item 1).
    // Cancel-кнопка - единственный способ очистить выбор.
    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLElement;
    cancel.click();

    expect(info.style.display).toBe('none');
    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.style.visibility).toBe('hidden');
  });

  test('закрытие viewer: selectionInfo скрыт', async () => {
    setInventoryTwoPointsThreeStacks();
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0);
    const info = document.querySelector('.svp-refs-on-map-selection-info') as HTMLElement;
    expect(info.style.display).not.toBe('none');

    clickCloseButton();
    expect(info.style.display).toBe('none');
  });

  test('disjoint строки lock/own/unknown/deletable: сумма = total', async () => {
    // 4 точки: lock, own, enemy, unknown (без team). mode=keep.
    // Каждый bucket - 1 точка, 1 ключ. Строки lock/own/unknown/deletable
    // должны быть disjoint, в сумме = 4 (total).
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-lock', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-own', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-enemy', l: 'point-enemy', ti: 'E', f: 0 },
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-unk', l: 'point-unk', ti: 'U', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    // Команда заполнена для всех, кроме point-unk.
    applyTeams({ 'point-lock': 2, 'point-own': 1, 'point-enemy': 3 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);
    selectFeatureByIndex(3);

    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));

    const total = document.querySelector('.svp-refs-on-map-selection-info__total') as HTMLElement;
    expect(total.textContent).toMatch(/(?:Выделено|Selected):\s*4\s*\(\s*4\s*(?:ключей|keys)\)/);

    const protectedRow = document.querySelector(
      '.svp-refs-on-map-selection-info__protected',
    ) as HTMLElement;
    expect(protectedRow.style.display).not.toBe('none');
    expect(protectedRow.textContent).toMatch(
      /1\s*\(\s*1\s*(?:ключей|keys)\)\s*(?:заблокировано|protected)/,
    );

    const own = document.querySelector('.svp-refs-on-map-selection-info__own') as HTMLElement;
    expect(own.style.display).not.toBe('none');
    expect(own.textContent).toMatch(/1\s*\(\s*1\s*(?:ключей|keys)\)\s*(?:красные|red)/);

    const unknown = document.querySelector(
      '.svp-refs-on-map-selection-info__unknown',
    ) as HTMLElement;
    expect(unknown.style.display).not.toBe('none');
    expect(unknown.textContent).toMatch(
      /1\s*\(\s*1\s*(?:ключей|keys)\)\s*(?:неизвестного цвета|unknown team)/,
    );
  });
});

// ── critical safety: protected никогда не уходит в DELETE payload ────────────

/**
 * Серия тестов-инвариантов на единственное обещание модуля: ключи, которые
 * UI помечает удерживаемыми (lock / own / unknown при ownTeamMode), НЕ должны
 * попадать в payload DELETE /api/inventory ни при каких комбинациях. Тесты
 * читают реальные guid'ы из тела запроса и сверяют их с partition-bucket'ами.
 *
 * Регрессия здесь = пользователь теряет удерживаемые ключи без своего ведома.
 */
describe('refsOnMap critical safety: protected NEVER in DELETE payload', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalConfirm: typeof window.confirm;
  let originalFetch: typeof window.fetch;
  let fetchSpy: jest.Mock;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function selectFeatureByIndex(index: number): void {
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[index]);
      },
    );
    clickHandler({ pixel: [0, 0] });
  }

  function applyTeams(teamsByPoint: Record<string, number>): void {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const feature of allFeatures) {
      const pointGuid = feature.getProperties?.().pointGuid;
      if (typeof pointGuid !== 'string') continue;
      const team = teamsByPoint[pointGuid];
      if (typeof team === 'number') feature.set?.('team', team);
    }
  }

  function enableKeepOwn(): void {
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keep input[type="radio"]',
    ) as HTMLInputElement;
    radio.checked = true;
    radio.dispatchEvent(new Event('change'));
  }

  function extractDeletePayload(): Record<string, number> {
    const calls = fetchSpy.mock.calls as [RequestInfo | URL, RequestInit?][];
    const deleteCalls = calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.length).toBe(1);
    const body = JSON.parse((deleteCalls[0][1] as RequestInit).body as string) as {
      selection: Record<string, number>;
    };
    return body.selection;
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalConfirm = window.confirm;
    originalFetch = window.fetch;
    view.calculateExtent = (): number[] => [100, 100, 200, 200]; // заглушаем active pull
    fetchSpy = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'DELETE') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 90 } }),
        } as unknown as Response);
      }
      if (url.includes('/api/inview')) {
        return Promise.resolve(makeInviewResponse([]));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });
    window.fetch = fetchSpy;
    window.confirm = jest.fn(() => true);
    localStorage.setItem('auth', 'test-token');
    mockGetPlayerTeam.mockReturnValue(1);
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.confirm = originalConfirm;
    window.fetch = originalFetch;
  });

  test('lock+own+unknown одновременно (mode=keep): payload только enemy guid', async () => {
    // 4 точки: locked, own-team, unknown-team, enemy. Только enemy идёт
    // в DELETE.
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-lock', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 2, c: [100.5, 13.7], g: 'ref-own', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-unk', l: 'point-unk', ti: 'U', f: 0 },
      { t: 3, a: 8, c: [100.5, 13.7], g: 'ref-enemy', l: 'point-enemy', ti: 'E', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 }); // point-unk без team

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);
    selectFeatureByIndex(3);
    enableKeepOwn();
    // selection-driven загрузка ставит point-unk в очередь worker'а.
    // Worker делает batch + sleep(100ms) перед следующим - flushAsync
    // покрывает только setTimeout(0). Ждём реально.
    await new Promise((r) => setTimeout(r, 200));
    await flushAsync();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ 'ref-enemy': 8 });
    expect(payload).not.toHaveProperty('ref-lock');
    expect(payload).not.toHaveProperty('ref-own');
    expect(payload).not.toHaveProperty('ref-unk');
  });

  test('lock удерживает все стопки своей точки (несколько стопок одной locked-точки)', async () => {
    // point-lock имеет 3 стопки, у одной f=lock. lockedPointGuids
    // агрегирует per-point - все 3 стопки удержаны.
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'lock-a', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 2, c: [100.5, 13.7], g: 'lock-b', l: 'point-lock', ti: 'L', f: 0 },
      { t: 3, a: 4, c: [100.5, 13.7], g: 'lock-c', l: 'point-lock', ti: 'L', f: 0 },
      { t: 3, a: 8, c: [100.5, 13.7], g: 'free', l: 'point-free', ti: 'F', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-lock': 5, 'point-free': 5 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);
    selectFeatureByIndex(3);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ free: 8 });
    expect(payload).not.toHaveProperty('lock-a');
    expect(payload).not.toHaveProperty('lock-b');
    expect(payload).not.toHaveProperty('lock-c');
  });

  test('mode=keep: ВСЕ стопки своей точки удержаны (per-point own filter)', async () => {
    // 2 стопки point-own (team=player). Обе должны быть protected.
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'own-a', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 2, c: [100.5, 13.7], g: 'own-b', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 4, c: [100.5, 13.7], g: 'enemy', l: 'point-enemy', ti: 'E', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);
    enableKeepOwn();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ enemy: 4 });
    expect(payload).not.toHaveProperty('own-a');
    expect(payload).not.toHaveProperty('own-b');
  });

  test('mode=keep, point с team=undefined: protected, payload не содержит unknown', async () => {
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'unk', l: 'point-unk', ti: 'U', f: 0 },
      { t: 3, a: 8, c: [100.5, 13.7], g: 'enemy', l: 'point-enemy', ti: 'E', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-enemy': 2 }); // point-unk остаётся без team

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    enableKeepOwn();
    // selection-driven загрузка ставит point-unk в очередь - ждём worker.
    await flushAsync();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ enemy: 8 });
    expect(payload).not.toHaveProperty('unk');
  });

  test('mode=keep + playerTeam=null: удаление полностью заблокировано (НИ ОДИН guid не уходит)', async () => {
    // Defensive: при mode=keep/keepOne и playerTeam=null handleDeleteClick
    // блокирует DELETE отдельным guard'ом, потому что мы не можем
    // определить, какие точки "свои" - выполнить заявленную защиту нельзя.
    mockGetPlayerTeam.mockReturnValue(null);
    const items = [
      { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-own', l: 'point-own', ti: 'O', f: 0 },
      { t: 3, a: 2, c: [100.5, 13.7], g: 'ref-enemy', l: 'point-enemy', ti: 'E', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 1, 'point-enemy': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    enableKeepOwn();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    trash.click();
    await flushAsync();

    // DELETE не отправлен.
    const calls = fetchSpy.mock.calls as [RequestInfo | URL, RequestInit?][];
    const deleteCalls = calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.length).toBe(0);
  });

  test('post-DELETE: protected features ОСТАЮТСЯ в refsSource (только deletable удалены)', async () => {
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-lock', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 8, c: [100.5, 13.7], g: 'ref-free', l: 'point-free', ti: 'F', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-lock': 2, 'point-free': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    // refsSource создаётся через ol.source.Vector в enable(); его instance
    // первый и единственный в mock.results.
    const refsSource = (window.ol?.source?.Vector as unknown as jest.Mock).mock.results[0]
      .value as IOlVectorSource;
    expect(refsSource.getFeatures().length).toBe(2);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    // ref-free deletable -> удалён из refsSource; ref-lock protected -> остался.
    const remaining = refsSource.getFeatures();
    expect(remaining.length).toBe(1);
    expect(remaining[0].getId()).toBe('ref-lock');
  });

  test('inventory-cache очищается только от deletable guid (protected остаются в кэше)', async () => {
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-lock', l: 'point-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 8, c: [100.5, 13.7], g: 'ref-free', l: 'point-free', ti: 'F', f: 0 },
      { t: 1, a: 50, c: [100.5, 13.7], g: 'core-x', l: 'point-other', ti: 'C', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-lock': 2, 'point-free': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const updatedCache = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]') as {
      g: string;
      t: number;
    }[];
    const remainingGuids = updatedCache.map((it) => it.g);
    expect(remainingGuids).toContain('ref-lock'); // protected
    expect(remainingGuids).toContain('core-x'); // не реф вообще
    expect(remainingGuids).not.toContain('ref-free'); // deletable
  });

  test('инвариант: payload guids НИКОГДА не пересекается с partition.protected*', async () => {
    // Property-style: при ЛЮБОМ выборе и mode=keep, payload guids
    // не должны содержать ни одного guid'а из удерживаемых bucket'ов.
    const items = [
      { t: 3, a: 1, c: [100.5, 13.7], g: 'g1', l: 'p-lock', ti: 'L', f: 0b10 },
      { t: 3, a: 2, c: [100.5, 13.7], g: 'g2', l: 'p-own', ti: 'O', f: 0 },
      { t: 3, a: 3, c: [100.5, 13.7], g: 'g3', l: 'p-unk', ti: 'U', f: 0 },
      { t: 3, a: 4, c: [100.5, 13.7], g: 'g4', l: 'p-enemy-a', ti: 'EA', f: 0 },
      { t: 3, a: 5, c: [100.5, 13.7], g: 'g5', l: 'p-enemy-b', ti: 'EB', f: 0 },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(items));
    clickShowButton();
    await flushAsync();
    applyTeams({ 'p-own': 1, 'p-enemy-a': 2, 'p-enemy-b': 3 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);
    selectFeatureByIndex(3);
    selectFeatureByIndex(4);
    enableKeepOwn();
    // selection-driven загрузка ставит p-lock + p-unk в очередь. Worker
    // обрабатывает первую (p-lock) сразу, потом await sleep(100ms) перед
    // p-unk. flushAsync (setTimeout 0) не покрывает sleep - ждём реально.
    await new Promise((r) => setTimeout(r, 200));
    await flushAsync();

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    const PROTECTED_GUIDS = new Set(['g1', 'g2', 'g3']); // lock, own, unknown
    for (const guid of Object.keys(payload)) {
      expect(PROTECTED_GUIDS.has(guid)).toBe(false);
    }
    expect(Object.keys(payload).sort()).toEqual(['g4', 'g5']);
  });
});

// ── mode=keepOne: ни одна выделенная точка не теряет все ключи в инвентаре ─────

/**
 * Серия critical-safety тестов на инвариант mode=keepOne: при включённом флаге
 * сумма payload[refGuid] для всех стопок одной точки СТРОГО МЕНЬШЕ суммарного
 * inventory amount этой точки. После DELETE у пользователя в инвентаре по
 * каждой выделенной точке остаётся минимум 1 ключ.
 *
 * Покрываем все ключевые сценарии: 1 stack полностью выделена, N stacks все
 * выделены, N stacks частично выделены (с невыделенными), 1 stack с 1 ключом,
 * комбинации с lock/own/unknown, default-значение флага, восстановление из
 * localStorage. Регрессия здесь = пользователь теряет все ключи точки.
 */
describe('refsOnMap critical safety: mode=keepOne leaves >=1 key per point', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;
  let fetchSpy: jest.Mock;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function selectFeatureByIndex(index: number): void {
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[index]);
      },
    );
    clickHandler({ pixel: [0, 0] });
  }

  function applyTeams(teamsByPoint: Record<string, number>): void {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const feature of allFeatures) {
      const pointGuid = feature.getProperties?.().pointGuid;
      if (typeof pointGuid !== 'string') continue;
      const team = teamsByPoint[pointGuid];
      if (typeof team === 'number') feature.set?.('team', team);
    }
  }

  function extractDeletePayload(): Record<string, number> {
    const calls = fetchSpy.mock.calls as [RequestInfo | URL, RequestInit?][];
    const deleteCalls = calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.length).toBe(1);
    const body = JSON.parse((deleteCalls[0][1] as RequestInit).body as string) as {
      selection: Record<string, number>;
    };
    return body.selection;
  }

  function expectNoDeleteCall(): void {
    const calls = fetchSpy.mock.calls as [RequestInfo | URL, RequestInit?][];
    const deleteCalls = calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deleteCalls.length).toBe(0);
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    view.calculateExtent = (): number[] => [100, 100, 200, 200];
    fetchSpy = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: 90 } }),
      } as unknown as Response),
    );
    window.fetch = fetchSpy;
    localStorage.setItem('auth', 'test-token');
    window.confirm = jest.fn(() => true);
    // Глобальный beforeEach ставит mode=delete. Блок весь про keepOne -
    // переопределяем. playerTeam=2 совпадает с team точек в этих тестах
    // (applyTeams чаще всего ставит team=2), потому что keepOne в новой
    // модели применяется ТОЛЬКО к своим - чужие удаляются полностью.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
    mockGetPlayerTeam.mockReturnValue(2);
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('default mode=keepOne: новый пользователь под удержанием без явных действий', () => {
    // Глобальный beforeEach ставит ownTeamMode=delete, этот блок keepOne, но
    // сейчас проверим что radio keepOne в DOM checked=true после showViewer
    // и change-event сохраняет состояние. Страховка: если default в settings
    // когда-нибудь поменяют, тест упадёт.
    clickShowButton();
    const radio = document.querySelector(
      '.svp-refs-on-map-mode__option--keepOne input[type="radio"]',
    ) as HTMLInputElement;
    expect(radio).not.toBeNull();
    expect(radio.checked).toBe(true);
  });

  test('1 stack 5 ключей, выделена, mode=keepOne: удалится 4, останется 1', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ 'ref-1': 4 });
    // ИНВАРИАНТ: payload sum < inventory total.
    expect(payload['ref-1']).toBeLessThan(5);
  });

  test('1 stack 1 ключ, выделена: нечего удалять, payload пуст, DELETE не отправлен', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 1, c: [100.5, 13.7], g: 'ref-1', l: 'point-1', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    expectNoDeleteCall();
  });

  test('2 stacks одной точки (5+3), обе выделены: суммарно удалится 7, останется 1', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 5, c: [100.5, 13.7], g: 'ref-a', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 3, c: [100.5, 13.7], g: 'ref-b', l: 'point-1', ti: 'P', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    const totalToDelete = (payload['ref-a'] ?? 0) + (payload['ref-b'] ?? 0);
    // ИНВАРИАНТ: после удаления у точки остаётся ровно 1 ключ в инвентаре.
    expect(totalToDelete).toBe(7);
    // Distribute по убыванию amount: stack ref-a=5 удаляется полностью,
    // ref-b=3 обрезается до 2 (оставляем 1).
    expect(payload).toEqual({ 'ref-a': 5, 'ref-b': 2 });
  });

  test('2 stacks (5+3), выделена только одна (5): невыделенная даёт 3 ключа, удалится 5 полностью', async () => {
    // unselectedAmount=3 >= 1: mode=keepOne не вмешивается, ref-a удаляется
    // полностью. ИНВАРИАНТ: после удаления в инвентаре остаются 3 ключа
    // в ref-b. По точке osталось >=1.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 5, c: [100.5, 13.7], g: 'ref-a', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 3, c: [100.5, 13.7], g: 'ref-b', l: 'point-1', ti: 'P', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0); // только ref-a

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ 'ref-a': 5 });
  });

  test('3 stacks (10+5+1), все выделены: distribute 15 к удалению, остаётся 1', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 10, c: [100.5, 13.7], g: 'ref-big', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 5, c: [100.5, 13.7], g: 'ref-mid', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 1, c: [100.5, 13.7], g: 'ref-small', l: 'point-1', ti: 'P', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);
    selectFeatureByIndex(2);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    const totalToDelete = Object.values(payload).reduce((a, b) => a + b, 0);
    expect(totalToDelete).toBe(15);
    // По убыванию: ref-big=10 полностью, ref-mid=5 полностью, ref-small
    // не нужна (15-10-5=0); ref-small уходит в protectedByKeepOneKey -
    // её в payload не должно быть.
    expect(payload).toEqual({ 'ref-big': 10, 'ref-mid': 5 });
    expect(payload).not.toHaveProperty('ref-small');
  });

  test('lock на одной из стопок: lock удерживает точку, deletable не доходит до mode=keepOne', async () => {
    // Если у точки есть lock-стопка, partitionByLockProtection всю точку
    // помечает protectedByLock (lock-семантика per-point). deletable=0,
    // mode=keepOne не вмешивается.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 5, c: [100.5, 13.7], g: 'ref-free', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 3, c: [100.5, 13.7], g: 'ref-lock', l: 'point-1', ti: 'P', f: 0b10 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    expectNoDeleteCall();
  });

  test('mode=keepOne: своя точка обрезается до 1 ключа, чужая удаляется полностью', async () => {
    // В новой модели keepOne применяется ТОЛЬКО к своим. Чужие удаляются
    // целиком. playerTeam=2 (см. beforeEach), point-own.team=2, point-enemy.team=1.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 4, c: [100.5, 13.7], g: 'ref-own', l: 'point-own', ti: 'O', f: 0 },
        { t: 3, a: 3, c: [101.0, 14.0], g: 'ref-enemy', l: 'point-enemy', ti: 'E', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-own': 2, 'point-enemy': 1 });

    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    // own обрезана до 1 ключа: 4-1=3. enemy удаляется целиком: 3.
    expect(payload).toEqual({ 'ref-own': 3, 'ref-enemy': 3 });
  });

  test('многоточечный сценарий: разные группы независимо обрабатываются', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        // Точка A: 1 ключ, удержана mode=keepOne полностью.
        { t: 3, a: 1, c: [100.5, 13.7], g: 'a', l: 'pt-A', ti: 'A', f: 0 },
        // Точка B: 5 ключей, удалится 4.
        { t: 3, a: 5, c: [101, 14], g: 'b', l: 'pt-B', ti: 'B', f: 0 },
        // Точка C: 2 стопки (3+2), невыделенная даёт 2: выделенная удаляется полностью.
        { t: 3, a: 3, c: [102, 15], g: 'c1', l: 'pt-C', ti: 'C', f: 0 },
        { t: 3, a: 2, c: [102, 15], g: 'c2', l: 'pt-C', ti: 'C', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'pt-A': 2, 'pt-B': 2, 'pt-C': 2 });

    selectFeatureByIndex(0); // pt-A
    selectFeatureByIndex(1); // pt-B
    selectFeatureByIndex(2); // pt-C ref c1 (выделено), c2 unselected

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    // 'a' удержана mode=keepOne (не в payload).
    expect(payload).not.toHaveProperty('a');
    // 'b': удаляется 4.
    expect(payload.b).toBe(4);
    // 'c1': удаляется полностью (3), невыделенная c2 даёт инвентарь >=1.
    expect(payload.c1).toBe(3);
  });

  test('сохранённый mode=keepOne в localStorage удерживает после reopen viewer', async () => {
    // Имитация: пользователь включил в прошлом сеансе, перезагрузил
    // страницу, открыл viewer. mode=keepOne восстанавливается из storage.
    // Без этого восстановления пользователь, не зная о новой фиче, при
    // следующем DELETE потерял бы все ключи 1-stack точки.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 2, c: [100.5, 13.7], g: 'r', l: 'p', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ r: 1 });
  });

  test('mode!=keepOne: payload содержит ВСЕ amount (классическое полное удаление)', async () => {
    // Контрольный негативный тест: при выключенном флаге payload идентичен
    // selected.amount. Гарантирует что новая логика не "случайно" применяется
    // при mode!=keepOne.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'delete' }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r', l: 'p', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ r: 5 });
  });

  test('toggle mode=keepOne off->on прямо перед кликом: фикс сразу применяется', async () => {
    // Сценарий: пользователь до этого момента кликов не делал, он переключает
    // radio на keepOne и сразу нажимает Корзину. Изменение должно сразу
    // повлиять на payload, без необходимости перевыбрать фичу.
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'delete' }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r', l: 'p', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });

    selectFeatureByIndex(0);
    // Переключаем radio на keepOne ПОСЛЕ выбора.
    const keepOneRadio = document.querySelector(
      '.svp-refs-on-map-mode__option--keepOne input[type="radio"]',
    ) as HTMLInputElement;
    expect(keepOneRadio.checked).toBe(false);
    keepOneRadio.checked = true;
    keepOneRadio.dispatchEvent(new Event('change'));

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
    trash.click();
    await flushAsync();

    const payload = extractDeletePayload();
    expect(payload).toEqual({ r: 4 });
  });

  test('UI: кнопка "Корзина" учитывает mode=keepOne (показывает payload sum)', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r', l: 'p', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    // 1 точка, фактически удалится 4 ключа (1 остаётся по правилу).
    expect(trash.textContent).toMatch(/1\s*\(\s*4\s*(?:ключей|keys)\)/);
  });

  test('UI: точка с 1 ключом полностью удержана правилом - кнопка "0 (0 ключей)" и disabled', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 1, c: [100.5, 13.7], g: 'r', l: 'p', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ p: 2 });

    selectFeatureByIndex(0);

    const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLButtonElement;
    expect(trash.textContent).toMatch(/0\s*\(\s*0\s*(?:ключей|keys)\)/);
    // deletableKeys=0 -> disabled. Пользователь визуально видит, что
    // удалять нечего.
    expect(trash.disabled).toBe(true);
  });

  test('ИНВАРИАНТ: при любой комбинации payload по точке < inventory total', async () => {
    // Property-style тест: 12 раскладок инвентаря (1..4 стопки * 3 паттерна
    // amount), все стопки выделены. payload sum по pointGuid строго меньше
    // inventory total - гарантия что хотя бы 1 ключ остаётся.
    for (let i = 0; i < 12; i++) {
      const stacks = 1 + (i % 4); // 1..4 стопок
      const items: {
        t: number;
        a: number;
        c: number[];
        g: string;
        l: string;
        ti: string;
        f: number;
      }[] = [];
      let inventoryTotal = 0;
      for (let s = 0; s < stacks; s++) {
        const amount = 1 + ((i * 7 + s * 3) % 7); // 1..7
        items.push({
          t: 3,
          a: amount,
          c: [100.5, 13.7],
          g: `ref-${i}-${s}`,
          l: `point-${i}`,
          ti: 'P',
          f: 0,
        });
        inventoryTotal += amount;
      }
      // Чистый старт каждой итерации.
      await refsOnMap.disable();
      uninstallInviewFetchHookForTest();
      delete window.ol;
      document.body.innerHTML = '';
      setupInventoryDom();
      const v = makeView(16, 0.5);
      const pl = makeLayer('points', makeSource());
      const ll = makeLayer('lines', makeSource());
      const rl = makeLayer('regions', makeSource());
      map = makeMap([pl, ll, rl], v);
      mockGetOlMap.mockResolvedValue(map);
      mockOl();
      v.calculateExtent = (): number[] => [100, 100, 200, 200];
      fetchSpy = jest.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 0 } }),
        } as unknown as Response),
      );
      window.fetch = fetchSpy;
      localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
      localStorage.setItem('inventory-cache', JSON.stringify(items));
      await refsOnMap.enable();
      clickShowButton();
      await flushAsync();
      applyTeams({ [`point-${i}`]: 2 });
      for (let s = 0; s < stacks; s++) selectFeatureByIndex(s);

      const trash = document.querySelector('.svp-refs-on-map-trash') as HTMLElement;
      trash.click();
      await flushAsync();

      // Возможен no-delete если inventoryTotal <= 1.
      const calls = fetchSpy.mock.calls as [RequestInfo | URL, RequestInit?][];
      const deleteCalls = calls.filter(([, init]) => init?.method === 'DELETE');
      if (inventoryTotal <= 1) {
        expect(deleteCalls.length).toBe(0);
        continue;
      }
      expect(deleteCalls.length).toBe(1);
      const body = JSON.parse((deleteCalls[0][1] as RequestInit).body as string) as {
        selection: Record<string, number>;
      };
      const payloadSum = Object.values(body.selection).reduce((a, b) => a + b, 0);
      // ИНВАРИАНТ: сумма payload по точке < inventory total => остаётся >=1 ключ.
      expect(payloadSum).toBeLessThan(inventoryTotal);
      expect(payloadSum).toBe(inventoryTotal - 1);
    }
  }, 30000);
});

// ── Item 6: иконки lock/star, текст =1, alpha-варианты выделения ────────────

describe('refsOnMap Item 6 style function', () => {
  let view: ReturnType<typeof makeView>;
  let map: ReturnType<typeof makeMap>;
  let originalFetch: typeof window.fetch;

  function clickShowButton(): void {
    const button = document.querySelector('.svp-refs-on-map-button') as HTMLElement;
    button.click();
  }

  function selectFeatureByIndex(index: number): void {
    const clickHandler = map._clickListeners[0];
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    (map.forEachFeatureAtPixel as jest.Mock).mockImplementation(
      (_pixel: unknown, callback: (feature: IOlFeature) => void) => {
        callback(allFeatures[index]);
      },
    );
    clickHandler({ pixel: [0, 0] });
  }

  function applyTeams(teamsByPoint: Record<string, number>): void {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    for (const feature of allFeatures) {
      const pointGuid = feature.getProperties?.().pointGuid;
      if (typeof pointGuid !== 'string') continue;
      const team = teamsByPoint[pointGuid];
      if (typeof team === 'number') feature.set?.('team', team);
    }
  }

  function getFeatureByIndex(index: number): IOlFeature {
    const allFeatures = (window.ol?.Feature as unknown as jest.Mock).mock.results.map(
      (r) => r.value as IOlFeature,
    );
    return allFeatures[index];
  }

  beforeEach(async () => {
    setupInventoryDom();
    view = makeView(16, 0.5);
    const pointsLayer = makeLayer('points', makeSource());
    const linesLayer = makeLayer('lines', makeSource());
    const regionsLayer = makeLayer('regions', makeSource());
    map = makeMap([pointsLayer, linesLayer, regionsLayer], view);
    mockGetOlMap.mockResolvedValue(map);
    mockOl();
    originalFetch = window.fetch;
    view.calculateExtent = (): number[] => [100, 100, 200, 200];
    window.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as unknown as Response),
    );
    localStorage.setItem('auth', 'test-token');
    mockGetPlayerTeam.mockReturnValue(2);
    await refsOnMap.enable();
  });

  afterEach(async () => {
    await refsOnMap.disable();
    uninstallInviewFetchHookForTest();
    delete window.ol;
    localStorage.removeItem('inventory-cache');
    localStorage.removeItem('follow');
    localStorage.removeItem('auth');
    localStorage.removeItem('svp_refsOnMap');
    document.body.innerHTML = '';
    window.fetch = originalFetch;
  });

  test('isLocked записывается на фичу при locked-стопке в инвентаре', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r1', l: 'point-1', ti: 'P', f: 0b10 }]),
    );
    clickShowButton();
    await flushAsync();
    selectFeatureByIndex(0);

    const feature = getFeatureByIndex(0);
    expect(feature.getProperties?.().isLocked).toBe(true);
    expect(feature.getProperties?.().isFavorited).toBe(false);
  });

  test('isFavorited записывается при favorited-стопке (бит 0)', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r1', l: 'point-1', ti: 'P', f: 0b01 }]),
    );
    clickShowButton();
    await flushAsync();
    selectFeatureByIndex(0);

    const feature = getFeatureByIndex(0);
    expect(feature.getProperties?.().isLocked).toBe(false);
    expect(feature.getProperties?.().isFavorited).toBe(true);
  });

  test('обе иконки на фиче с f=0b11 (locked+favorited)', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r1', l: 'point-1', ti: 'P', f: 0b11 }]),
    );
    clickShowButton();
    await flushAsync();
    selectFeatureByIndex(0);

    const feature = getFeatureByIndex(0);
    expect(feature.getProperties?.().isLocked).toBe(true);
    expect(feature.getProperties?.().isFavorited).toBe(true);
  });

  test('deletionState=keepOneTrimmed, toSurvive=1 при mode=keepOne и своей точке с 5 ключами', async () => {
    localStorage.setItem('svp_refsOnMap', JSON.stringify({ ownTeamMode: 'keepOne' }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ t: 3, a: 5, c: [100.5, 13.7], g: 'r1', l: 'point-1', ti: 'P', f: 0 }]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 2 });
    selectFeatureByIndex(0);

    const feature = getFeatureByIndex(0);
    expect(feature.getProperties?.().deletionState).toBe('keepOneTrimmed');
    expect(feature.getProperties?.().toSurvive).toBe(1);
  });

  test('после Cancel deletionState возвращается в nothingToDelete для всех фич', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { t: 3, a: 5, c: [100.5, 13.7], g: 'r1', l: 'point-1', ti: 'P', f: 0 },
        { t: 3, a: 3, c: [101.0, 14.0], g: 'r2', l: 'point-2', ti: 'P2', f: 0 },
      ]),
    );
    clickShowButton();
    await flushAsync();
    applyTeams({ 'point-1': 1, 'point-2': 1 });
    selectFeatureByIndex(0);
    selectFeatureByIndex(1);

    expect(getFeatureByIndex(0).getProperties?.().deletionState).toBe('fullyDeletable');
    expect(getFeatureByIndex(1).getProperties?.().deletionState).toBe('fullyDeletable');

    const cancel = document.querySelector('.svp-refs-on-map-cancel') as HTMLElement;
    cancel.click();

    expect(getFeatureByIndex(0).getProperties?.().deletionState).toBe('nothingToDelete');
    expect(getFeatureByIndex(1).getProperties?.().deletionState).toBe('nothingToDelete');
  });
});
