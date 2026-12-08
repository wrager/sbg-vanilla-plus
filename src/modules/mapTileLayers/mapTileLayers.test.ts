import { mapTileLayers, findBaseLayers } from './mapTileLayers';
import type { IOlLayer, IOlMap, IOlTileSource, IOlVectorSource, IOlView } from '../../core/olMap';
import { hasTileSource } from '../../core/olMap';

// ── helpers ──────────────────────────────────────────────────────────────────

function makeFakeSource(): IOlVectorSource {
  return {
    getFeatures: () => [],
    addFeature: jest.fn(),
    clear: jest.fn(),
    on: jest.fn(),
    un: jest.fn(),
  };
}

function makeTileLayer(
  name: string,
  source: IOlVectorSource | null = makeFakeSource(),
): IOlLayer & { setSource: jest.Mock; getSource: () => IOlVectorSource | null } {
  let currentSource = source;
  return {
    get: (key: string) => (key === 'name' ? name : undefined),
    getClassName: () =>
      name === 'base' || name === 'tiles' ? 'ol-layer__base' : 'ol-layer__' + name,
    getSource: () => currentSource,
    setSource: jest.fn((s: IOlVectorSource | null) => {
      currentSource = s;
    }),
  };
}

function makeVectorLayer(name: string): IOlLayer {
  return {
    get: (key: string) => (key === 'name' ? name : undefined),
    getSource: () => null,
  };
}

function makeView(): IOlView {
  return {
    padding: [0, 0, 0, 0],
    getCenter: () => undefined,
    setCenter: () => {},
    calculateExtent: () => [0, 0, 0, 0],
    changed: () => {},
    getRotation: () => 0,
    setRotation: () => {},
  };
}

function makeMap(layers: IOlLayer[]): IOlMap {
  return {
    getView: () => makeView(),
    getSize: () => [800, 600],
    getLayers: () => ({ getArray: () => layers }),
    getInteractions: () => ({ getArray: () => [] }),
    addLayer: jest.fn(),
    removeLayer: jest.fn(),
    updateSize: jest.fn(),
  };
}

function mockOlWithXyz(): jest.Mock {
  const xyzConstructor = jest.fn().mockImplementation(() => makeFakeSource());
  window.ol = {
    Map: { prototype: { getView: jest.fn() } },
    source: {
      XYZ: xyzConstructor as unknown as new (opts: {
        url?: string;
        crossOrigin?: string;
        attributions?: string;
      }) => IOlTileSource,
    },
  };
  return xyzConstructor;
}

function createLayersConfigPopup(savedBaselayer = 'osm'): HTMLElement {
  const popup = document.createElement('div');
  popup.className = 'layers-config popup pp-center';
  popup.innerHTML = `
    <div class="layers-config__list">
      <h4 class="layers-config__subheader" data-i18n="layers.baselayers.header">Baselayer</h4>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="nil"> <span>Empty</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="osm"${savedBaselayer === 'osm' ? ' checked' : ''}> <span>OSM</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="cdb"> <span>Carto</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="goo"> <span>Google Satellite</span></label>
    </div>
    <div class="layers-config__buttons">
      <button id="layers-config__save">Save</button>
    </div>
  `;
  return popup;
}

function createLayersConfigPopupBeta(savedBaselayer = 'osm'): HTMLElement {
  const popup = document.createElement('div');
  popup.className = 'layers-config popup pp-center hidden';
  popup.innerHTML = `
    <h3 class="layers-config__header" data-i18n="layers.header">Map Config</h3>
    <div class="layers-config__list">
      <h4 class="layers-config__subheader" data-i18n="layers.baselayers.header">Baselayer</h4>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="nil"> <span>Empty</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="osm"${savedBaselayer === 'osm' ? ' checked' : ''}> <span>OSM</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="cdb"> <span>Carto</span></label>
      <label class="layers-config__entry"><input type="radio" name="baselayer" value="goo"> <span>Google Satellite</span></label>
      <h4 class="layers-config__subheader" data-i18n="layers.objects.header">Objects</h4>
      <label class="layers-config__entry"><input type="checkbox" data-setting="plrhid" data-invert=""> <span>Player</span></label>
      <label class="layers-config__entry"><input type="checkbox" name="layer" value="0"> <span>Points</span></label>
      <label class="layers-config__entry"><input type="checkbox" name="layer" value="1"> <span>Lines</span></label>
      <label class="layers-config__entry"><input type="checkbox" name="layer" value="2"> <span>Regions</span></label>
      <h4 class="layers-config__subheader" data-i18n="layers.lights.header">Highlighter</h4>
      <label class="layers-config__entry" for="map-lights-top" data-i18n="layers.lights.subheader-top">Top</label>
      <select class="layers-config__select" id="map-lights-top"><option value="0">None</option></select>
      <label class="layers-config__entry" for="map-lights-bottom" data-i18n="layers.lights.subheader-bottom">Bottom</label>
      <select class="layers-config__select" id="map-lights-bottom"><option value="0">None</option></select>
      <label class="layers-config__entry" for="map-lights-text" data-i18n="layers.lights.subheader-text">Text</label>
      <select class="layers-config__select" id="map-lights-text"><option value="0">None</option></select>
    </div>
    <div class="layers-config__buttons">
      <button id="layers-config__save">Save</button>
    </div>
  `;
  return popup;
}

// Правило внедрённого фильтра целиком, а не его текст: проверять надо, к какому
// элементу правило применится, а не какая строка попала в style.
function tileFilterRule(): CSSStyleRule {
  const style = document.getElementById('svp-mapTileLayersFilter');
  if (!(style instanceof HTMLStyleElement)) throw new Error('Стиль фильтра тайлов не внедрён');
  const rule = style.sheet?.cssRules[0];
  if (!(rule instanceof CSSStyleRule)) throw new Error('В стиле фильтра тайлов нет правила');
  return rule;
}

// Разметка слоёв OL: canvas лежит внутри div слоя (refs/game/dom/body.html).
// data-code игра проставляет по своей настройке base (setBaselayer).
function createOlLayersDom(dataCode: string): { base: HTMLElement; canvas: HTMLElement } {
  const layers = document.createElement('div');
  layers.className = 'ol-unselectable ol-layers';
  const base = document.createElement('div');
  base.className = 'ol-layer__base';
  base.setAttribute('data-code', dataCode);
  const canvas = document.createElement('canvas');
  base.appendChild(canvas);
  layers.appendChild(base);
  document.body.appendChild(layers);
  return { base, canvas };
}

// Игровое правило инверсии подложки (refs/game/css/variables.css). Взят
// селектор, а не объявление: тесту нужно знать, попадает ли наш фильтр в тот же
// элемент, что и игровой.
const GAME_DARK_OSM_SELECTOR = ":root[data-theme='dark'] .ol-layer__base[data-code='osm']";

// ── hasTileSource type guard ─────────────────────────────────────────────────

describe('hasTileSource', () => {
  test('returns true for layer with setSource function', () => {
    const layer = makeTileLayer('base');
    expect(hasTileSource(layer)).toBe(true);
  });

  test('returns false for layer without setSource', () => {
    const layer = makeVectorLayer('points');
    expect(hasTileSource(layer)).toBe(false);
  });
});

describe('findBaseLayers', () => {
  test('находит одиночную подложку по классу слоя', () => {
    const tileLayer = makeTileLayer('base');
    const pointsLayer = makeVectorLayer('points');
    const olMap = makeMap([tileLayer, pointsLayer]);
    expect(findBaseLayers(olMap)?.raster).toBe(tileLayer);
  });

  test('skips points layer', () => {
    const pointsLayer = makeVectorLayer('points');
    const tileLayer = makeTileLayer('tiles');
    const olMap = makeMap([pointsLayer, tileLayer]);
    expect(findBaseLayers(olMap)?.raster).toBe(tileLayer);
  });

  test('returns null when no tile layer found', () => {
    const pointsLayer = makeVectorLayer('points');
    const olMap = makeMap([pointsLayer]);
    expect(findBaseLayers(olMap)).toBeNull();
  });

  test('returns null for empty layers', () => {
    const olMap = makeMap([]);
    expect(findBaseLayers(olMap)).toBeNull();
  });
});

// ── module metadata ──────────────────────────────────────────────────────────

describe('mapTileLayers metadata', () => {
  test('has correct id', () => {
    expect(mapTileLayers.id).toBe('mapTileLayers');
  });

  test('has map category', () => {
    expect(mapTileLayers.category).toBe('map');
  });

  test('is enabled by default', () => {
    expect(mapTileLayers.defaultEnabled).toBe(true);
  });

  test('has localized name and description', () => {
    expect(mapTileLayers.name.ru).toBeTruthy();
    expect(mapTileLayers.name.en).toBeTruthy();
    expect(mapTileLayers.description.ru).toBeTruthy();
    expect(mapTileLayers.description.en).toBeTruthy();
  });
});

// ── enable / disable ─────────────────────────────────────────────────────────

jest.mock('../../core/olMap', () => {
  const actual = jest.requireActual<typeof import('../../core/olMap')>('../../core/olMap');
  return {
    ...actual,
    getOlMap: jest.fn(),
  };
});

import { getOlMap } from '../../core/olMap';

const mockGetOlMap = getOlMap as jest.MockedFunction<typeof getOlMap>;

describe('Подложки SBG 0.7.2', () => {
  function makeBaseLayer(kind: string, visible: boolean) {
    return {
      ...makeTileLayer(kind),
      getClassName: () => 'ol-layer__base ' + kind,
      getVisible: () => visible,
      setVisible: (value: boolean) => {
        visible = value;
      },
    };
  }

  function prepareMap(stock: string) {
    const isVector = stock === 'ofm' || stock === 'cdb';
    const vector = makeBaseLayer('vector', isVector);
    const raster = makeBaseLayer('raster', !isVector);
    const regions = makeTileLayer('regions');
    const group = {
      ...makeVectorLayer(''),
      getLayers: () => ({ getArray: () => [vector, raster] }),
    };
    mockGetOlMap.mockResolvedValue(makeMap([group, regions, makeTileLayer('lines')]));
    const popup = createLayersConfigPopupBeta();
    const google = popup.querySelector<HTMLInputElement>('input[value="goo"]');
    if (!google) throw new Error('Нет последней подложки');
    google.value = 'ofm';
    google
      .closest('label')
      ?.insertAdjacentHTML(
        'afterend',
        '<h4 data-i18n="layers.filters.header"></h4><input class="baselayer-filter" type="range">',
      );
    const radio = popup.querySelector<HTMLInputElement>(`input[value="${stock}"]`);
    if (radio) radio.checked = true;
    document.body.append(popup);
    return { vector, raster, regions, popup };
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('svp_mapTileLayerUrl', 'https://tiles.example.com/{z}/{x}/{y}.png');
    mockOlWithXyz();
  });

  afterEach(async () => {
    await mapTileLayers.disable();
    delete window.ol;
    document.querySelector('.layers-config')?.remove();
    localStorage.clear();
  });

  test('предлагает оба варианта и адрес между подложками и фильтрами', async () => {
    const { popup, raster, vector } = prepareMap('ofm');
    localStorage.removeItem('svp_mapTileLayerUrl');
    await mapTileLayers.init();
    await mapTileLayers.enable();
    const radios = popup.querySelectorAll<HTMLInputElement>('input[name="baselayer"]');
    expect(Array.from(radios, (radio) => radio.value)).toEqual([
      'nil',
      'osm',
      'cdb',
      'ofm',
      'svp-custom',
      'svp-custom-dark',
    ]);
    expect(radios[4].disabled).toBe(true);
    expect(radios[5].disabled).toBe(true);
    expect(
      popup.querySelector('.svp-tile-url-entry + [data-i18n="layers.filters.header"]'),
    ).not.toBeNull();
    expect(vector.getVisible()).toBe(true);
    expect(raster.getVisible()).toBe(false);
  });

  test.each(['svp-custom', 'svp-custom-dark'])(
    'сохранённые %s не меняют регионы и переживают смену темы',
    async (variant) => {
      const { popup, raster, vector, regions } = prepareMap('cdb');
      const original = raster.getSource();
      const regionsSource = regions.getSource();
      localStorage.setItem('svp_mapTileLayer', variant);
      await mapTileLayers.enable();
      expect(regions.getSource()).toBe(regionsSource);
      expect(raster.getSource()).not.toBe(original);
      expect(popup.querySelector<HTMLInputElement>('input[name="baselayer"]:checked')?.value).toBe(
        variant,
      );
      const custom = raster.getSource();
      vector.setVisible(true);
      raster.setVisible(false);
      expect(vector.getVisible()).toBe(false);
      expect(raster.getVisible()).toBe(true);
      expect(raster.getSource()).toBe(custom);
      const filter = tileFilterRule().style.getPropertyValue('filter');
      for (const variable of ['--bfbrgt', '--bfcntr', '--bfstrn', '--bfhuer']) {
        expect(filter).toContain(variable);
      }
      expect(filter.match(/invert\(1\)/g) ?? []).toHaveLength(
        variant === 'svp-custom-dark' ? 1 : 0,
      );
      await mapTileLayers.disable();
      expect(vector.getVisible()).toBe(true);
      expect(raster.getVisible()).toBe(false);
      expect(raster.getSource()).toBe(original);
      expect(popup.querySelector<HTMLInputElement>('input[value="cdb"]')?.checked).toBe(true);
      await mapTileLayers.enable();
      expect(raster.getVisible()).toBe(true);
      expect(vector.getVisible()).toBe(false);
      expect(regions.getSource()).toBe(regionsSource);
    },
  );

  test.each(['osm', 'nil', 'cdb', 'ofm'])(
    'возвращает штатную карту %s после своих тайлов',
    async (stock) => {
      const { popup, raster, vector, regions } = prepareMap('osm');
      const isVector = stock === 'ofm' || stock === 'cdb';
      const source = makeFakeSource();
      const radio = popup.querySelector<HTMLInputElement>(`input[value="${stock}"]`);
      if (!radio) throw new Error('Нет игровой подложки');
      radio.addEventListener('change', () => {
        vector.setVisible(isVector);
        if (!isVector) raster.setSource(source);
        raster.setVisible(!isVector);
      });
      await mapTileLayers.enable();
      popup.querySelector<HTMLInputElement>('input[value="svp-custom-dark"]')?.click();
      expect(raster.getVisible()).toBe(true);
      expect(vector.getVisible()).toBe(false);
      expect(localStorage.getItem('svp_mapTileLayer')).toBe('svp-custom-dark');
      radio.click();
      expect(raster.getVisible()).toBe(!isVector);
      expect(vector.getVisible()).toBe(isVector);
      if (!isVector) expect(raster.getSource()).toBe(source);
      expect(regions.setSource).not.toHaveBeenCalled();
      expect(document.getElementById('svp-mapTileLayersFilter')).toBeNull();
      expect(localStorage.getItem('svp_mapTileLayer')).toBeNull();
    },
  );

  test('выключение восстанавливает собственные и унаследованные методы слоёв', async () => {
    const { raster, vector } = prepareMap('ofm');
    const visibility = Object.getOwnPropertyDescriptor(raster, 'setVisible');
    const source = Object.getOwnPropertyDescriptor(raster, 'setSource');
    const prototype = { setVisible: vector.setVisible };
    Object.setPrototypeOf(vector, prototype);
    Reflect.deleteProperty(vector, 'setVisible');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    await mapTileLayers.enable();
    expect(raster.getVisible()).toBe(true);
    await mapTileLayers.disable();
    expect(Object.getOwnPropertyDescriptor(raster, 'setVisible')).toEqual(visibility);
    expect(Object.getOwnPropertyDescriptor(raster, 'setSource')).toEqual(source);
    expect(Object.getOwnPropertyDescriptor(vector, 'setVisible')).toBeUndefined();
    expect(vector.setVisible).toBe(prototype.setVisible);
  });

  test('без подложки пропускает все игровые слои с setSource', async () => {
    const layers = ['regions', 'lines', 'points', 'player'].map((name) => makeTileLayer(name));
    const sources = layers.map((layer) => layer.getSource());
    mockGetOlMap.mockResolvedValue(makeMap(layers));
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    await mapTileLayers.enable();
    layers.forEach((layer, index) => {
      expect(layer.getSource()).toBe(sources[index]);
    });
  });
});

describe('mapTileLayers enable/disable', () => {
  let tileLayer: ReturnType<typeof makeTileLayer>;
  let olMap: IOlMap;

  beforeEach(() => {
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileLayerUrl');
    localStorage.removeItem('svp_mapTileGameLayer');
    tileLayer = makeTileLayer('base');
    const pointsLayer = makeVectorLayer('points');
    olMap = makeMap([tileLayer, pointsLayer]);
    mockGetOlMap.mockResolvedValue(olMap);
    mockOlWithXyz();
  });

  afterEach(async () => {
    await mapTileLayers.disable();
    delete window.ol;
    document.querySelectorAll('.layers-config').forEach((el) => {
      el.remove();
    });
  });

  test('saves original source on enable', async () => {
    const originalSource = tileLayer.getSource();
    await mapTileLayers.enable();
    // Source should remain unchanged (no custom layer selected)
    expect(tileLayer.getSource()).toBe(originalSource);
  });

  test('applies custom source on enable when saved in localStorage', async () => {
    const originalSource = tileLayer.getSource();
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();
    // Source should have been replaced with XYZ source
    expect(tileLayer.getSource()).not.toBe(originalSource);
  });

  test('restores original source on disable', async () => {
    const originalSource = tileLayer.getSource();
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();
    await mapTileLayers.disable();
    expect(tileLayer.getSource()).toBe(originalSource);
  });

  test('handles disable before getOlMap resolves', async () => {
    let resolveMap: (map: IOlMap) => void = () => {};
    mockGetOlMap.mockReturnValue(
      new Promise((resolve) => {
        resolveMap = resolve;
      }),
    );

    const enablePromise = mapTileLayers.enable();
    await mapTileLayers.disable();
    resolveMap(olMap);
    await enablePromise;

    // Should not have modified the tile layer since disable was called first
    expect(tileLayer.setSource).not.toHaveBeenCalled();
  });

  test('does nothing if tile layer not found', async () => {
    const olMapNoTiles = makeMap([makeVectorLayer('points')]);
    mockGetOlMap.mockResolvedValue(olMapNoTiles);
    await mapTileLayers.enable();
    // Should not throw
  });
});

// ── setSource interception ──────────────────────────────────────────────────

describe('mapTileLayers setSource interception', () => {
  let tileLayer: ReturnType<typeof makeTileLayer>;

  beforeEach(() => {
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileLayerUrl');
    localStorage.removeItem('svp_mapTileGameLayer');
    tileLayer = makeTileLayer('base');
    const pointsLayer = makeVectorLayer('points');
    const olMap = makeMap([tileLayer, pointsLayer]);
    mockGetOlMap.mockResolvedValue(olMap);
    mockOlWithXyz();
  });

  afterEach(async () => {
    await mapTileLayers.disable();
    delete window.ol;
    document.querySelectorAll('.layers-config').forEach((el) => {
      el.remove();
    });
  });

  test('blocks game setSource calls while custom tiles active', async () => {
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const customSource = tileLayer.getSource();

    // Simulate game trying to overwrite the source
    tileLayer.setSource(makeFakeSource());

    // Our custom source should still be active (game call was intercepted)
    expect(tileLayer.getSource()).toBe(customSource);
  });

  test('disable ignores game setSource requests and restores pre-lock source', async () => {
    const sourceBeforeCustom = tileLayer.getSource();
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    // Simulate game calling setSource for unknown "svp-custom" value (garbage)
    tileLayer.setSource(makeFakeSource());

    // Disable should restore source from before custom, not game's garbage
    await mapTileLayers.disable();
    expect(tileLayer.getSource()).toBe(sourceBeforeCustom);
  });

  test('restores original source when game made no request', async () => {
    const originalSource = tileLayer.getSource();
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    // No game source request
    await mapTileLayers.disable();
    expect(tileLayer.getSource()).toBe(originalSource);
  });

  test('lockGameSource captures current source for accurate restore', async () => {
    await mapTileLayers.enable();

    // Simulate game changing source (e.g., user switched to Carto)
    const cartoSource = makeFakeSource();
    tileLayer.setSource(cartoSource);

    // Now select custom tiles — lockGameSource should capture cartoSource
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');

    // Re-enable to trigger custom source application (lockGameSource captures current)
    await mapTileLayers.disable();
    await mapTileLayers.enable();

    // Disable should restore cartoSource (captured at lock time), not original OSM
    await mapTileLayers.disable();
    expect(tileLayer.getSource()).toBe(cartoSource);
  });

  test('restores original setSource method on disable', async () => {
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    // setSource should be proxied — calling it should not change the source
    const customSource = tileLayer.getSource();
    tileLayer.setSource(makeFakeSource());
    expect(tileLayer.getSource()).toBe(customSource);

    await mapTileLayers.disable();

    // setSource should be restored — calling it should change the source
    const newSource = makeFakeSource();
    tileLayer.setSource(newSource);
    expect(tileLayer.getSource()).toBe(newSource);
  });
});

// ── popup injection ──────────────────────────────────────────────────────────

describe('mapTileLayers popup injection', () => {
  let tileLayer: ReturnType<typeof makeTileLayer>;
  let xyzConstructor: jest.Mock;

  beforeEach(() => {
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileLayerUrl');
    localStorage.removeItem('svp_mapTileGameLayer');
    tileLayer = makeTileLayer('base');
    const pointsLayer = makeVectorLayer('points');
    const olMap = makeMap([tileLayer, pointsLayer]);
    mockGetOlMap.mockResolvedValue(olMap);
    xyzConstructor = mockOlWithXyz();
  });

  afterEach(async () => {
    await mapTileLayers.disable();
    delete window.ol;
    document.querySelectorAll('.layers-config').forEach((el) => {
      el.remove();
    });
  });

  test('injects custom radio buttons when popup appears', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);

    // Wait for MutationObserver to fire
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    const darkRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom-dark"]',
    );
    expect(customRadio).not.toBeNull();
    expect(darkRadio).not.toBeNull();
  });

  test('injects custom radio buttons into 0.6.1 popup with Objects/Highlighter sections', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopupBeta();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    const darkRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom-dark"]',
    );
    expect(customRadio).not.toBeNull();
    expect(darkRadio).not.toBeNull();
  });

  test('0.6.1 injection размещает custom-опции между baselayer и Objects, не после Highlighter', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopupBeta();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Порядок внутри .layers-config__list: baselayer-radios → svp-custom* →
    // <h4>Objects</h4> → checkboxes → <h4>Highlighter</h4> → selects.
    // Проверяем, что наш svp-custom попадает ДО subheader'а Objects.
    const list = popup.querySelector('.layers-config__list');
    if (!list) throw new Error('layers-config__list not rendered');

    const children = Array.from(list.children);
    const customEntryIndex = children.findIndex((el) =>
      el.querySelector('input[name="baselayer"][value="svp-custom"]'),
    );
    const objectsHeaderIndex = children.findIndex(
      (el) => el.getAttribute('data-i18n') === 'layers.objects.header',
    );

    expect(customEntryIndex).toBeGreaterThan(-1);
    expect(objectsHeaderIndex).toBeGreaterThan(-1);
    expect(customEntryIndex).toBeLessThan(objectsHeaderIndex);
  });

  test('0.6.1 injection не ломает секции Objects и Highlighter', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopupBeta();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(popup.querySelector('input[name="layer"][value="0"]')).not.toBeNull();
    expect(popup.querySelector('input[name="layer"][value="1"]')).not.toBeNull();
    expect(popup.querySelector('input[name="layer"][value="2"]')).not.toBeNull();
    expect(popup.querySelector('#map-lights-top')).not.toBeNull();
    expect(popup.querySelector('#map-lights-bottom')).not.toBeNull();
    expect(popup.querySelector('#map-lights-text')).not.toBeNull();
  });

  test('URL input is a textarea for multi-line display', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const urlInput = popup.querySelector('.svp-tile-url-input');
    expect(urlInput).not.toBeNull();
    expect(urlInput?.tagName).toBe('TEXTAREA');
  });

  test('radio buttons are disabled when URL is empty', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    expect(customRadio?.disabled).toBe(true);
  });

  test('radio buttons are enabled when URL is set', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    expect(customRadio?.disabled).toBe(false);
  });

  test('selecting custom radio instantly applies tiles and persists', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const originalSource = tileLayer.getSource();
    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    if (customRadio) {
      customRadio.checked = true;
      customRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    expect(tileLayer.getSource()).not.toBe(originalSource);
    expect(localStorage.getItem('svp_mapTileLayer')).toBe('svp-custom');
  });

  test('selecting game radio restores and clears localStorage', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const osmRadio = popup.querySelector<HTMLInputElement>('input[name="baselayer"][value="osm"]');
    if (osmRadio) {
      osmRadio.checked = true;
      osmRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    expect(localStorage.getItem('svp_mapTileLayer')).toBeNull();
  });

  test('save button does not affect custom tiles', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const sourceBeforeSave = tileLayer.getSource();
    const saveButton = popup.querySelector('#layers-config__save');
    saveButton?.dispatchEvent(new Event('click', { bubbles: true }));

    // Save should not change source
    expect(tileLayer.getSource()).toBe(sourceBeforeSave);
  });

  test('disable removes CSS filter', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom-dark');
    await mapTileLayers.enable();
    await mapTileLayers.disable();

    expect(document.getElementById('svp-mapTileLayersFilter')).toBeNull();
  });

  test('cleans up injected elements on disable', async () => {
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Verify injection happened
    expect(popup.querySelector('.svp-tile-url-input')).not.toBeNull();

    await mapTileLayers.disable();

    // Injected elements should be removed
    expect(popup.querySelector('.svp-tile-url-input')).toBeNull();
    expect(popup.querySelector('input[value="svp-custom"]')).toBeNull();
  });

  test('disable restores game radio selection in popup', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // OSM is checked by default in our test popup
    const osmRadio = popup.querySelector<HTMLInputElement>('input[name="baselayer"][value="osm"]');
    expect(osmRadio?.checked).toBe(true);

    // Select custom tiles
    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    if (customRadio) {
      customRadio.checked = true;
      customRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // OSM is now unchecked (same radio name group)
    expect(osmRadio?.checked).toBe(false);

    // Disable module → should restore OSM radio
    await mapTileLayers.disable();

    // Our custom radio is removed, OSM should be re-checked
    expect(popup.querySelector('input[value="svp-custom"]')).toBeNull();
    expect(osmRadio?.checked).toBe(true);
  });

  test('saves game radio value to localStorage on custom select', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom"]',
    );
    if (customRadio) {
      customRadio.checked = true;
      customRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    expect(localStorage.getItem('svp_mapTileGameLayer')).toBe('osm');
  });

  test('clears game radio from localStorage when game radio selected', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    localStorage.setItem('svp_mapTileGameLayer', 'osm');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const cdbRadio = popup.querySelector<HTMLInputElement>('input[name="baselayer"][value="cdb"]');
    if (cdbRadio) {
      cdbRadio.checked = true;
      cdbRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    expect(localStorage.getItem('svp_mapTileGameLayer')).toBeNull();
  });

  test('URL input change re-applies tiles when custom radio is selected', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const urlInput = popup.querySelector<HTMLTextAreaElement>('.svp-tile-url-input');
    if (urlInput) {
      urlInput.value = 'https://new-tiles.example.com/{z}/{x}/{y}.png';
      urlInput.dispatchEvent(new Event('input'));
    }

    expect(localStorage.getItem('svp_mapTileLayerUrl')).toBe(
      'https://new-tiles.example.com/{z}/{x}/{y}.png',
    );
  });

  test('creates XYZ source with url template', async () => {
    localStorage.setItem('svp_mapTileLayerUrl', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');
    await mapTileLayers.enable();

    const lastCallArgs = xyzConstructor.mock.lastCall as unknown[];
    const lastCall = lastCallArgs[0] as Record<string, unknown>;
    expect(lastCall).toHaveProperty('url', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  });
});

// ── persistence ──────────────────────────────────────────────────────────────

describe('mapTileLayers persistence', () => {
  beforeEach(() => {
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileLayerUrl');
    localStorage.removeItem('svp_mapTileGameLayer');
  });

  test('selecting custom radio persists both URL and variant', async () => {
    const tileLayer = makeTileLayer('base');
    const olMap = makeMap([tileLayer, makeVectorLayer('points')]);
    mockGetOlMap.mockResolvedValue(olMap);
    mockOlWithXyz();

    localStorage.setItem('svp_mapTileLayerUrl', 'https://tiles.example.com/{z}/{x}/{y}.png');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const customRadio = popup.querySelector<HTMLInputElement>(
      'input[name="baselayer"][value="svp-custom-dark"]',
    );
    if (customRadio) {
      customRadio.checked = true;
      customRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    expect(localStorage.getItem('svp_mapTileLayerUrl')).toBe(
      'https://tiles.example.com/{z}/{x}/{y}.png',
    );
    expect(localStorage.getItem('svp_mapTileLayer')).toBe('svp-custom-dark');

    await mapTileLayers.disable();
    delete window.ol;
    popup.remove();
  });

  test('disable + re-enable restores custom tiles from localStorage', async () => {
    const tileLayer = makeTileLayer('base');
    const olMap = makeMap([tileLayer, makeVectorLayer('points')]);
    mockGetOlMap.mockResolvedValue(olMap);
    mockOlWithXyz();

    localStorage.setItem('svp_mapTileLayerUrl', 'https://tiles.example.com/{z}/{x}/{y}.png');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom');

    // Enable → custom tiles applied
    await mapTileLayers.enable();
    const sourceBeforeDisable = tileLayer.getSource();

    // Disable → original source restored
    await mapTileLayers.disable();
    const sourceAfterDisable = tileLayer.getSource();
    expect(sourceAfterDisable).not.toBe(sourceBeforeDisable);

    // Re-enable → custom tiles should come back
    await mapTileLayers.enable();
    expect(tileLayer.getSource()).not.toBe(sourceAfterDisable);

    // URL and variant still in localStorage
    expect(localStorage.getItem('svp_mapTileLayerUrl')).toBe(
      'https://tiles.example.com/{z}/{x}/{y}.png',
    );
    expect(localStorage.getItem('svp_mapTileLayer')).toBe('svp-custom');

    await mapTileLayers.disable();
    delete window.ol;
  });
});

// ── фильтр подложки ──────────────────────────────────────────────────────────

/*
 * Наш фильтр обязан висеть на том же элементе, который фильтрует игра
 * (GAME_DARK_OSM_SELECTOR): фильтры предка и потомка не отменяют друг друга, а
 * перемножаются, поэтому фильтр на canvas игровую инверсию слоя не снимал.
 *
 * Проверки идут по селектору и объявлению правила, а не по getComputedStyle:
 * каскад jsdom наивный (без специфичности и без !important, выигрывает
 * последнее правило в порядке документа), и вычисленное значение про приоритет
 * ничего бы не доказало.
 */
describe('mapTileLayers tile filter', () => {
  const VARIANTS: [variant: string, filter: string][] = [
    ['svp-custom', 'none'],
    ['svp-custom-dark', 'invert(1) hue-rotate(180deg)'],
  ];

  beforeEach(() => {
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileGameLayer');
    localStorage.setItem('svp_mapTileLayerUrl', 'https://tiles.example.com/{z}/{x}/{y}.png');
    mockGetOlMap.mockResolvedValue(makeMap([makeTileLayer('base'), makeVectorLayer('points')]));
    mockOlWithXyz();
  });

  afterEach(async () => {
    await mapTileLayers.disable();
    delete window.ol;
    localStorage.removeItem('svp_mapTileLayer');
    localStorage.removeItem('svp_mapTileLayerUrl');
    document.querySelectorAll('.ol-layers').forEach((element) => {
      element.remove();
    });
    document.documentElement.removeAttribute('data-theme');
  });

  test.each(VARIANTS)(
    'вариант %s фильтрует слой карты, а не его canvas',
    async (variant, filter) => {
      localStorage.setItem('svp_mapTileLayer', variant);
      const { base, canvas } = createOlLayersDom('osm');

      await mapTileLayers.enable();

      const rule = tileFilterRule();
      expect(base.matches(rule.selectorText)).toBe(true);
      expect(canvas.matches(rule.selectorText)).toBe(false);
      expect(rule.style.getPropertyValue('filter')).toBe(filter);
      expect(rule.style.getPropertyPriority('filter')).toBe('important');
    },
  );

  test('фильтр ложится на тот же элемент, который фильтрует игра', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem('svp_mapTileLayer', 'svp-custom-dark');
    const { base } = createOlLayersDom('osm');

    await mapTileLayers.enable();

    // Комбинация, в которой игровое правило включено.
    expect(document.querySelector(GAME_DARK_OSM_SELECTOR)).toBe(base);
    // Тот же элемент - объявления конкурируют, и !important побеждает. Разные
    // элементы - фильтры перемножаются, и никакой !important этого не отменит.
    expect(document.querySelector(tileFilterRule().selectorText)).toBe(base);
  });

  // Игровое правило включается по html[data-theme='dark'] И data-code='osm'.
  // Тему игра пишет сырым значением настройки, prefers-color-scheme в её CSS
  // нет, поэтому 'auto' при тёмной системе правило не включает. data-code
  // остаётся от последнего выбранного игрового слоя: модуль его не меняет.
  const THEME_BASE_MATRIX: [theme: string, dataCode: string, gameRuleApplies: boolean][] = [
    ['light', 'osm', false],
    ['light', 'cdb', false],
    ['light', 'goo', false],
    ['light', 'nil', false],
    ['dark', 'osm', true],
    ['dark', 'cdb', false],
    ['dark', 'goo', false],
    ['dark', 'nil', false],
    ['auto', 'osm', false],
    ['auto', 'cdb', false],
    ['auto', 'goo', false],
    ['auto', 'nil', false],
  ];

  describe.each(VARIANTS)('вариант %s', (variant, filter) => {
    test.each(THEME_BASE_MATRIX)(
      'тема %s, подложка %s: фильтр остаётся нашим',
      async (theme, dataCode, gameRuleApplies) => {
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('svp_mapTileLayer', variant);
        const { base, canvas } = createOlLayersDom(dataCode);

        await mapTileLayers.enable();

        const rule = tileFilterRule();
        expect(base.matches(rule.selectorText)).toBe(true);
        expect(canvas.matches(rule.selectorText)).toBe(false);
        expect(rule.style.getPropertyValue('filter')).toBe(filter);
        // Источник недетерминированности: игровое правило включено ровно в
        // одной комбинации из двенадцати, а наше - во всех.
        expect(base.matches(GAME_DARK_OSM_SELECTOR)).toBe(gameRuleApplies);
      },
    );
  });

  test('выбор игрового слоя снимает наш фильтр', async () => {
    localStorage.setItem('svp_mapTileLayer', 'svp-custom-dark');
    createOlLayersDom('osm');
    await mapTileLayers.enable();

    const popup = createLayersConfigPopup();
    document.body.appendChild(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.getElementById('svp-mapTileLayersFilter')).not.toBeNull();

    const osmRadio = popup.querySelector<HTMLInputElement>('input[name="baselayer"][value="osm"]');
    if (osmRadio) {
      osmRadio.checked = true;
      osmRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Иначе наш !important продолжил бы подавлять уже нативный фильтр игры.
    expect(document.getElementById('svp-mapTileLayersFilter')).toBeNull();

    popup.remove();
  });
});
