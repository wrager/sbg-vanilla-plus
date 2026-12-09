import type { IFeatureModule } from '../../core/moduleRegistry';
import type { IOlMap, IOlLayer, IOlVectorSource } from '../../core/olMap';
import { getOlMap, hasTileSource } from '../../core/olMap';
import { injectStyles, removeStyles } from '../../core/dom';
import { t } from '../../core/l10n';
import styles from './styles.css?inline';

const MODULE_ID = 'mapTileLayers';
const STORAGE_KEY_URL = 'svp_mapTileLayerUrl';
const STORAGE_KEY_LAYER = 'svp_mapTileLayer';
const STORAGE_KEY_GAME_LAYER = 'svp_mapTileGameLayer';
const CUSTOM_VALUE = 'svp-custom';
const CUSTOM_DARK_VALUE = 'svp-custom-dark';
const TILE_FILTER_ID = 'mapTileLayersFilter';
/*
 * Фильтр игры висит на самом слое. Если применить инверсию к canvas внутри
 * него, тёмный вариант OSM инвертирует подложку второй раз.
 */
const LIGHT_FILTER_CSS = '.ol-layer__base { filter: none !important; }';
const DARK_FILTER_CSS = '.ol-layer__base { filter: invert(1) hue-rotate(180deg) !important; }';
const BASE_FILTERS =
  'brightness(var(--bfbrgt, 1)) contrast(var(--bfcntr, 1)) saturate(var(--bfstrn, 1))';

type TileLayer = IOlLayer & {
  setSource(source: unknown): void;
};

const LABEL_CUSTOM = { en: 'Custom tiles', ru: 'Свои тайлы' };
const LABEL_CUSTOM_DARK = { en: 'Custom tiles (dark)', ru: 'Свои тайлы (тёмная)' };

let enabled = false;
let gameTileLayer: TileLayer | null = null;
let gameVectorLayer: IOlLayer | null = null;
let restoreLayerMethods: (() => void) | null = null;
let originalSource: IOlVectorSource | null = null;
let originalSetSource: ((source: unknown) => void) | null = null;
let gameRequestedSource: unknown = null;
let hasGameRequest = false;
let popupObserver: MutationObserver | null = null;
let injectedElements: HTMLElement[] = [];
let boundChangeHandler: ((event: Event) => void) | null = null;
let changeTarget: Element | null = null;
let lastGameRadioValue: string | null = null;

interface IBaseLayers {
  raster: TileLayer;
  vector: IOlLayer | null;
}

export function findBaseLayers(olMap: IOlMap): IBaseLayers | null {
  for (const layer of olMap.getLayers().getArray()) {
    const children = layer.getLayers?.().getArray();
    if (children) {
      const raster = children.find((child) => child.getClassName?.() === 'ol-layer__base raster');
      const vector = children.find((child) => child.getClassName?.() === 'ol-layer__base vector');
      if (
        raster &&
        vector &&
        hasTileSource(raster) &&
        raster.setVisible &&
        vector.setVisible &&
        raster.getVisible &&
        vector.getVisible
      ) {
        return { raster, vector };
      }
    } else if (layer.getClassName?.() === 'ol-layer__base' && hasTileSource(layer)) {
      return { raster: layer, vector: null };
    }
  }
  return null;
}

function saveLayerMethod(layer: IOlLayer, name: 'setVisible' | 'setSource'): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(layer, name);
  return () => {
    if (descriptor) Object.defineProperty(layer, name, descriptor);
    else Reflect.deleteProperty(layer, name);
  };
}

/*
 * При смене темы игра снова выбирает видимую подложку. Сохраняем её выбор
 * для возврата к штатной карте, пока на экране остаются свои тайлы.
 */
function holdVisibility(layer: IOlLayer, visible: boolean): () => void {
  const setVisible = layer.setVisible?.bind(layer);
  const initial = layer.getVisible?.();
  if (!setVisible || initial === undefined) throw new Error('Недоступна видимость подложки');
  let requested = initial;
  const restore = saveLayerMethod(layer, 'setVisible');
  setVisible(visible);
  layer.setVisible = (value) => {
    requested = value;
  };
  return () => {
    restore();
    setVisible(requested);
  };
}

function loadSelectedLayer(): string | null {
  return localStorage.getItem(STORAGE_KEY_LAYER);
}

function loadTileUrl(): string {
  return localStorage.getItem(STORAGE_KEY_URL) ?? '';
}

function isCustomValue(value: string): boolean {
  return value === CUSTOM_VALUE || value === CUSTOM_DARK_VALUE;
}

function lockGameSource(): void {
  if (!gameTileLayer || originalSetSource) return;
  const restoreSource = saveLayerMethod(gameTileLayer, 'setSource');
  restoreLayerMethods = restoreSource;
  if (gameVectorLayer) {
    const restoreVector = holdVisibility(gameVectorLayer, false);
    const restoreRaster = holdVisibility(gameTileLayer, true);
    restoreLayerMethods = () => {
      restoreSource();
      restoreRaster();
      restoreVector();
    };
  }
  originalSource = gameTileLayer.getSource();
  originalSetSource = gameTileLayer.setSource.bind(gameTileLayer);
  gameTileLayer.setSource = (source: unknown) => {
    gameRequestedSource = source;
    hasGameRequest = true;
  };
}

/**
 * @param forceOriginal — true при disable модуля: всегда восстанавливать
 *   originalSource (source до custom tiles), игнорируя gameRequestedSource,
 *   который может содержать мусор от обработки игрой неизвестного "svp-custom".
 *   false при переключении на game radio: применить source, запрошенный игрой
 *   (игра уже вызвала setSource для нового baselayer через перехваченный proxy).
 */
function unlockGameSource(forceOriginal = false): void {
  if (!gameTileLayer || !originalSetSource) return;
  restoreLayerMethods?.();
  restoreLayerMethods = null;
  if (!forceOriginal && hasGameRequest) {
    gameTileLayer.setSource(gameRequestedSource);
  } else {
    gameTileLayer.setSource(originalSource);
  }
  originalSetSource = null;
  gameRequestedSource = null;
  hasGameRequest = false;
}

function applyTileSource(url: string, variant: string): void {
  const OlXyz = window.ol?.source?.XYZ;
  if (!url || !OlXyz || !gameTileLayer) return;

  lockGameSource();

  const source = new OlXyz({ url });
  if (originalSetSource) {
    originalSetSource(source);
  }

  const isDark = variant === CUSTOM_DARK_VALUE;
  if (gameVectorLayer) {
    const hue = isDark ? 'calc(var(--bfhuer, 0deg) + 180deg)' : 'var(--bfhuer, 0deg)';
    const filter = `${isDark ? 'invert(1) ' : ''}${BASE_FILTERS} hue-rotate(${hue})`;
    injectStyles(`.ol-layer__base.raster { filter: ${filter} !important; }`, TILE_FILTER_ID);
  } else {
    injectStyles(isDark ? DARK_FILTER_CSS : LIGHT_FILTER_CSS, TILE_FILTER_ID);
  }
}

function removeCustomTiles(): void {
  unlockGameSource();
  removeStyles(TILE_FILTER_ID);
}

function applyCustomSource(): void {
  const url = loadTileUrl();
  const variant = loadSelectedLayer();
  if (!variant || !isCustomValue(variant)) return;
  applyTileSource(url, variant);
}

function updateRadioState(urlInput: HTMLTextAreaElement, radios: HTMLInputElement[]): void {
  const hasUrl = urlInput.value.trim().length > 0;
  for (const radio of radios) {
    radio.disabled = !hasUrl;
  }
}

function injectIntoPopup(popup: Element): void {
  const list = popup.querySelector('.layers-config__list');
  if (!list) return;

  const gameRadios = list.querySelectorAll<HTMLInputElement>('input[name="baselayer"]');
  if (gameRadios.length === 0) return;
  const insertAfter = gameRadios[gameRadios.length - 1].closest('.layers-config__entry');
  if (!insertAfter) return;

  const urlWrapper = document.createElement('div');
  urlWrapper.className = 'layers-config__entry svp-tile-url-entry';
  const urlInput = document.createElement('textarea');
  urlInput.className = 'svp-tile-url-input';
  urlInput.placeholder = 'https://example.com/tiles/{z}/{x}/{y}.png';
  urlInput.value = loadTileUrl();
  urlInput.rows = 2;
  urlWrapper.appendChild(urlInput);

  const customRadios: HTMLInputElement[] = [];

  function createRadioLabel(value: string, label: { en: string; ru: string }): HTMLLabelElement {
    const radioLabel = document.createElement('label');
    radioLabel.className = 'layers-config__entry';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'baselayer';
    radio.value = value;
    radio.disabled = !urlInput.value.trim();
    customRadios.push(radio);
    const span = document.createElement('span');
    span.textContent = t(label);
    radioLabel.append(radio, ' ', span);
    return radioLabel;
  }

  const customLabel = createRadioLabel(CUSTOM_VALUE, LABEL_CUSTOM);
  const customDarkLabel = createRadioLabel(CUSTOM_DARK_VALUE, LABEL_CUSTOM_DARK);

  urlInput.addEventListener('input', () => {
    updateRadioState(urlInput, customRadios);
    const checkedCustom = customRadios.find((r) => r.checked);
    if (checkedCustom) {
      const url = urlInput.value.trim();
      if (url) {
        localStorage.setItem(STORAGE_KEY_URL, url);
        applyTileSource(url, checkedCustom.value);
      }
    }
  });

  const checkedGameRadio = list.querySelector<HTMLInputElement>('input[name="baselayer"]:checked');
  if (checkedGameRadio && !isCustomValue(checkedGameRadio.value)) {
    lastGameRadioValue = checkedGameRadio.value;
  }

  const saved = loadSelectedLayer();
  if (saved && isCustomValue(saved)) {
    const targetRadio = customRadios.find((r) => r.value === saved);
    if (targetRadio && !targetRadio.disabled) {
      targetRadio.checked = true;
    }
  }

  insertAfter.after(urlWrapper);
  insertAfter.after(customDarkLabel);
  insertAfter.after(customLabel);

  injectedElements.push(customLabel, customDarkLabel, urlWrapper);

  const handleRadioChange = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.name !== 'baselayer') return;
    if (isCustomValue(target.value) && target.checked) {
      const url = urlInput.value.trim();
      if (url) {
        if (lastGameRadioValue) {
          localStorage.setItem(STORAGE_KEY_GAME_LAYER, lastGameRadioValue);
        }
        localStorage.setItem(STORAGE_KEY_URL, url);
        localStorage.setItem(STORAGE_KEY_LAYER, target.value);
        applyTileSource(url, target.value);
      }
    } else if (target.checked) {
      lastGameRadioValue = target.value;
      localStorage.removeItem(STORAGE_KEY_GAME_LAYER);
      localStorage.removeItem(STORAGE_KEY_LAYER);
      removeCustomTiles();
    }
  };
  boundChangeHandler = handleRadioChange;
  changeTarget = list;
  list.addEventListener('change', handleRadioChange);
}

function cleanupInjected(): void {
  if (changeTarget && boundChangeHandler) {
    changeTarget.removeEventListener('change', boundChangeHandler);
    boundChangeHandler = null;
    changeTarget = null;
  }
  for (const element of injectedElements) {
    element.remove();
  }
  injectedElements = [];
}

/**
 * Restore the game's radio selection in the popup after module disable.
 * Must be called AFTER cleanupInjected (our change handler removed)
 * so the dispatched change event only reaches the game's handler.
 */
function restoreGameRadioSelection(): void {
  const savedValue = lastGameRadioValue ?? localStorage.getItem(STORAGE_KEY_GAME_LAYER);
  if (!savedValue) return;

  const popup = document.querySelector('.layers-config');
  if (!popup) return;

  const radios = popup.querySelectorAll<HTMLInputElement>('input[name="baselayer"]');
  for (const radio of radios) {
    if (radio.value === savedValue) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      break;
    }
  }
}

function onMutation(mutations: MutationRecord[]): void {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node instanceof HTMLElement && node.classList.contains('layers-config')) {
        injectIntoPopup(node);
        return;
      }
    }
    for (const node of mutation.removedNodes) {
      if (node instanceof HTMLElement && node.classList.contains('layers-config')) {
        cleanupInjected();
        return;
      }
    }
  }
}

export const mapTileLayers: IFeatureModule = {
  id: MODULE_ID,
  name: { en: 'Custom map tiles', ru: 'Свои тайлы карты' },
  description: {
    en: 'Adds custom tile layers to the map layer switcher (light and dark variants)',
    ru: 'Добавляет свои тайлы карты в переключатель слоёв (светлые и тёмные варианты)',
  },
  defaultEnabled: true,
  category: 'map',

  init() {},

  enable() {
    enabled = true;
    return getOlMap().then((olMap) => {
      if (!enabled) return;

      const layers = findBaseLayers(olMap);
      if (!layers) return;
      gameTileLayer = layers.raster;
      gameVectorLayer = layers.vector;

      const saved = loadSelectedLayer();
      const url = loadTileUrl();
      if (saved && isCustomValue(saved) && url) {
        applyCustomSource();
      }

      injectStyles(styles, MODULE_ID);

      const existingPopup = document.querySelector('.layers-config');
      if (existingPopup) {
        injectIntoPopup(existingPopup);
      }

      popupObserver = new MutationObserver(onMutation);
      popupObserver.observe(document.body, { childList: true });
    });
  },

  disable() {
    enabled = false;

    unlockGameSource(true);
    removeStyles(TILE_FILTER_ID);
    removeStyles(MODULE_ID);
    cleanupInjected();
    restoreGameRadioSelection();
    popupObserver?.disconnect();
    popupObserver = null;

    gameTileLayer = null;
    gameVectorLayer = null;
    originalSource = null;
    lastGameRadioValue = null;
  },
};
