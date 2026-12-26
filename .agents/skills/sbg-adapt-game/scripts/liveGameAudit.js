/*
 * Нельзя отправлять отсюда сетевые запросы за заголовком x-sbg-version или
 * вызывать игровые обработчики, чтобы не нарушать запрет автоматизации игры.
 * Скрипт не читает localStorage['auth'] и не выводит координаты, названия точек
 * и GUID, чтобы отчёт из DevTools можно было безопасно вставлять в чат и PR.
 */
(() => {
  'use strict';

  const ITEM_TYPE_CORE = 1;
  const ITEM_TYPE_CATALYSER = 2;
  const ITEM_TYPE_REFERENCE = 3;
  const ITEM_TYPE_BROOM = 4;
  const KNOWN_REFERENCE_FLAGS = new Set([0, 1, 2, 3]);
  const SAFE_SETTINGS_PREVIEW_KEYS = ['lang', 'theme', 'base', 'usegrb'];

  function isRecord(value) {
    return typeof value === 'object' && value !== null;
  }

  function describeValueType(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) {
      const elementTypes = [...new Set(value.map((entry) => describePrimitiveOrKind(entry)))];
      return `array[${value.length}]<${elementTypes.join('|') || 'empty'}>`;
    }
    return describePrimitiveOrKind(value);
  }

  function describePrimitiveOrKind(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number') {
      if (Number.isInteger(value)) return 'int';
      if (Number.isFinite(value)) return 'float';
      return 'non-finite-number';
    }
    return typeof value;
  }

  function createDict() {
    return Object.create(null);
  }

  function incrementCounter(counter, key) {
    counter[key] = (counter[key] ?? 0) + 1;
  }

  function isInventoryCore(value) {
    return (
      isRecord(value) &&
      typeof value.g === 'string' &&
      value.t === ITEM_TYPE_CORE &&
      typeof value.l === 'number' &&
      typeof value.a === 'number'
    );
  }

  function isInventoryCatalyser(value) {
    return (
      isRecord(value) &&
      typeof value.g === 'string' &&
      value.t === ITEM_TYPE_CATALYSER &&
      typeof value.l === 'number' &&
      typeof value.a === 'number'
    );
  }

  function isInventoryReference(value) {
    if (
      !isRecord(value) ||
      typeof value.g !== 'string' ||
      value.t !== ITEM_TYPE_REFERENCE ||
      typeof value.l !== 'string' ||
      typeof value.a !== 'number' ||
      !Number.isFinite(value.a)
    ) {
      return false;
    }
    if (value.f !== undefined && value.f !== null && !Number.isInteger(value.f)) {
      return false;
    }
    return true;
  }

  function isKnownReferenceProtectionFlag(value) {
    return value === null || KNOWN_REFERENCE_FLAGS.has(value);
  }

  function inspectReferenceProtection(items) {
    let hasReferences = false;
    for (const item of items) {
      if (!isRecord(item) || typeof item.t !== 'number' || !Number.isFinite(item.t)) {
        return 'blocked';
      }
      if (item.t !== ITEM_TYPE_REFERENCE) continue;
      if (!isInventoryReference(item) || !isKnownReferenceProtectionFlag(item.f)) {
        return 'blocked';
      }
      hasReferences = true;
    }
    return hasReferences ? 'supported' : 'empty';
  }

  function isInventoryReferenceFull(value) {
    if (!isInventoryReference(value)) return false;
    return (
      Array.isArray(value.c) &&
      value.c.length === 2 &&
      typeof value.c[0] === 'number' &&
      typeof value.c[1] === 'number' &&
      typeof value.ti === 'string'
    );
  }

  function isInventoryBroom(value) {
    return (
      isRecord(value) &&
      typeof value.g === 'string' &&
      value.t === ITEM_TYPE_BROOM &&
      typeof value.l === 'number' &&
      typeof value.a === 'number'
    );
  }

  function isInventoryItem(value) {
    return (
      isInventoryCore(value) ||
      isInventoryCatalyser(value) ||
      isInventoryReference(value) ||
      isInventoryBroom(value)
    );
  }

  function describeReferenceFlag(flagValue) {
    if (flagValue === undefined) return 'undefined';
    if (flagValue === null) return 'null';
    if (Number.isInteger(flagValue)) {
      return flagValue >= 0 && flagValue <= 255 ? `int:${flagValue}` : 'int:out-of-range';
    }
    return `type:${describeValueType(flagValue)}`;
  }

  function readStorageRaw(key) {
    try {
      return { ok: true, raw: localStorage.getItem(key) };
    } catch (error) {
      return {
        ok: false,
        raw: null,
        error: error instanceof Error ? error.name : 'storage-error',
      };
    }
  }

  function auditInventoryCache() {
    const readResult = readStorageRaw('inventory-cache');
    if (!readResult.ok) return { status: 'storage-error', error: readResult.error };
    if (readResult.raw === null) return { status: 'missing', totalEntries: 0 };

    let parsed;
    try {
      parsed = JSON.parse(readResult.raw);
    } catch {
      return { status: 'invalid-json' };
    }

    if (!Array.isArray(parsed)) {
      return { status: 'not-array', actualType: describeValueType(parsed) };
    }

    const byType = createDict();
    const unmatchedByType = createDict();
    const flagDistribution = createDict();
    let matchedInventoryItem = 0;
    let rawCores = 0;
    let validCores = 0;
    let rawCatalysers = 0;
    let validCatalysers = 0;
    let rawBrooms = 0;
    let validBrooms = 0;
    let rawReferences = 0;
    let validReferencesBasic = 0;
    let validReferencesFull = 0;

    for (const entry of parsed) {
      const typeKey =
        isRecord(entry) && !Array.isArray(entry)
          ? entry.t === undefined
            ? 'missing-t'
            : `t:${describePrimitiveOrKind(entry.t)}:${typeof entry.t === 'number' ? entry.t : ''}`
          : `non-record:${describeValueType(entry)}`;

      if (!byType[typeKey]) {
        byType[typeKey] = { count: 0, fieldTypes: createDict() };
      }
      byType[typeKey].count += 1;

      if (isRecord(entry) && !Array.isArray(entry)) {
        for (const [field, fieldValue] of Object.entries(entry)) {
          if (!byType[typeKey].fieldTypes[field]) {
            byType[typeKey].fieldTypes[field] = createDict();
          }
          incrementCounter(byType[typeKey].fieldTypes[field], describeValueType(fieldValue));
        }
      }

      if (isInventoryItem(entry)) {
        matchedInventoryItem += 1;
      } else {
        incrementCounter(unmatchedByType, typeKey);
      }

      if (isRecord(entry) && entry.t === ITEM_TYPE_CORE) {
        rawCores += 1;
        if (isInventoryCore(entry)) validCores += 1;
      } else if (isRecord(entry) && entry.t === ITEM_TYPE_CATALYSER) {
        rawCatalysers += 1;
        if (isInventoryCatalyser(entry)) validCatalysers += 1;
      } else if (isRecord(entry) && entry.t === ITEM_TYPE_BROOM) {
        rawBrooms += 1;
        if (isInventoryBroom(entry)) validBrooms += 1;
      } else if (isRecord(entry) && entry.t === ITEM_TYPE_REFERENCE) {
        rawReferences += 1;
        incrementCounter(flagDistribution, describeReferenceFlag(entry.f));
        if (isInventoryReference(entry)) validReferencesBasic += 1;
        if (isInventoryReferenceFull(entry)) validReferencesFull += 1;
      }
    }

    const protectionState = inspectReferenceProtection(parsed);

    return {
      status: 'ok',
      totalEntries: parsed.length,
      byType,
      svpParsers: {
        matchedInventoryItem,
        unmatchedEntries: parsed.length - matchedInventoryItem,
        unmatchedByType,
        cores: {
          rawCount: rawCores,
          validCount: validCores,
          rejectedCount: rawCores - validCores,
        },
        catalysers: {
          rawCount: rawCatalysers,
          validCount: validCatalysers,
          rejectedCount: rawCatalysers - validCatalysers,
        },
        brooms: {
          rawCount: rawBrooms,
          validCount: validBrooms,
          rejectedCount: rawBrooms - validBrooms,
        },
        references: {
          rawCount: rawReferences,
          validBasicCount: validReferencesBasic,
          validFullCount: validReferencesFull,
          rejectedBasicCount: rawReferences - validReferencesBasic,
          rejectedFullCount: rawReferences - validReferencesFull,
          flagDistribution,
          protectionFlagSupportAvailable: protectionState === 'supported',
          referenceProtectionBlocked: protectionState === 'blocked',
        },
      },
    };
  }

  function auditJsonObjectKey(storageKey, safePreviewKeys) {
    const readResult = readStorageRaw(storageKey);
    if (!readResult.ok) return { status: 'storage-error', error: readResult.error };
    if (readResult.raw === null) return { status: 'missing' };

    let parsed;
    try {
      parsed = JSON.parse(readResult.raw);
    } catch {
      return { status: 'invalid-json' };
    }

    if (!isRecord(parsed) || Array.isArray(parsed)) {
      return { status: 'not-object', actualType: describeValueType(parsed) };
    }

    const fieldTypes = createDict();
    for (const [field, fieldValue] of Object.entries(parsed)) {
      fieldTypes[field] = describeValueType(fieldValue);
    }

    const result = { status: 'ok', fieldTypes };
    if (safePreviewKeys && safePreviewKeys.length > 0) {
      const safePreview = createDict();
      for (const key of safePreviewKeys) {
        if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
        const value = parsed[key];
        if (typeof value === 'boolean' || typeof value === 'number') {
          safePreview[key] = value;
        } else if (typeof value === 'string' && value.length <= 32) {
          safePreview[key] = value;
        }
      }
      result.safePreview = safePreview;
    }

    return result;
  }

  function parseResourceUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
    try {
      return new URL(rawUrl, location.href);
    } catch {
      return null;
    }
  }

  function extractAssetBasename(url) {
    if (!url) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : null;
  }

  function auditVersionAndAssets() {
    const loadingElement = document.querySelector('.loading-screen__version');
    const loadingScreenText = loadingElement
      ? (loadingElement.textContent ?? '').trim().slice(0, 80)
      : null;
    const stockMatch = loadingScreenText ? loadingScreenText.match(/Stock\/([\w.-]+)/) : null;

    const scriptBasenames = [...document.querySelectorAll('script[src]')]
      .map((element) => extractAssetBasename(parseResourceUrl(element.getAttribute('src'))))
      .filter(Boolean);
    const styleBasenames = [...document.querySelectorAll('link[rel="stylesheet"][href]')]
      .map((element) => extractAssetBasename(parseResourceUrl(element.getAttribute('href'))))
      .filter(Boolean);

    const resources =
      typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
        ? performance.getEntriesByType('resource').map((entry) => parseResourceUrl(entry.name))
        : [];
    const resourceBasenames = resources
      .map(extractAssetBasename)
      .filter(
        (name) =>
          name !== null &&
          (/^(?:script|intel|style|ol)@/.test(name) ||
            /^(?:toastify|i18next)\./.test(name) ||
            /\.json$/.test(name)),
      );

    return {
      loadingScreenText,
      versionFromLoadingScreen: stockMatch ? stockMatch[1] : null,
      domScripts: [...new Set(scriptBasenames)],
      domStyles: [...new Set(styleBasenames)],
      observedGameResources: [...new Set(resourceBasenames)],
      inventoryFetchedInSession: resources.some(
        (url) => url?.origin === location.origin && url.pathname === '/api/inventory',
      ),
      xSbgVersionHeaderCheck:
        'Verify x-sbg-version passively in DevTools Network on an already completed /api/self response',
    };
  }

  function auditSvpRuntime() {
    const hashMatch = /[#&]svp-disabled=([01])(?:$|&)/.exec(location.hash);
    let killswitchActive;
    if (hashMatch) {
      killswitchActive = hashMatch[1] === '1';
    } else {
      try {
        // Игра может очистить location.hash после старта, тогда признак остается только в sessionStorage.
        killswitchActive = sessionStorage.getItem('svp_disabled') === '1';
      } catch {
        killswitchActive = null;
      }
    }
    const svpDomPresent = document.querySelector('[id^="svp-"]') !== null;
    const settingsEntryPresent = document.getElementById('svp-game-settings-entry') !== null;
    const windowShowInfo = typeof window.showInfo;
    return {
      svpActive: svpDomPresent || windowShowInfo === 'function',
      killswitchActive,
      svpDomPresent,
      settingsEntryPresent,
      windowShowInfo,
    };
  }

  function auditGlobalsAndDom() {
    const followRead = readStorageRaw('follow');
    const baseLayerElement = document.querySelector('.ol-layer__base');

    return {
      globals: {
        olMapConstructor: typeof window.ol?.Map,
        olMapGetView: typeof window.ol?.Map?.prototype?.getView,
        toastifyShowToast: typeof window.Toastify?.prototype?.showToast,
        i18nextT: typeof window.i18next?.t,
        jqueryLocalize: typeof window.$?.fn?.localize,
        hammerEmit: typeof window.Hammer?.Manager?.prototype?.emit,
      },
      storageFollow: followRead.ok
        ? {
            present: followRead.raw !== null,
            length: followRead.raw ? followRead.raw.length : 0,
          }
        : { status: 'storage-error', error: followRead.error },
      themeAndBaseAttributes: {
        htmlDataTheme: document.documentElement.getAttribute('data-theme'),
        baseLayerDataCode: baseLayerElement ? baseLayerElement.getAttribute('data-code') : null,
      },
      domAnchors: {
        mapRoot: document.getElementById('map') !== null,
        olViewport: document.querySelector('.ol-viewport') !== null,
        olLayerBase: baseLayerElement !== null,
        regionPicker: document.querySelector('.region-picker') !== null,
        infoPopup: document.querySelector('.info') !== null,
        infoButtons: document.querySelector('.i-buttons') !== null,
        infoStatTools: document.querySelector('.i-stat__tools') !== null,
        infoRefCounter: document.getElementById('i-ref') !== null,
        selfInventoryCounter: document.getElementById('self-info__inv') !== null,
        selfInventoryLimit: document.getElementById('self-info__inv-lim') !== null,
        opsButton: document.getElementById('ops') !== null,
        attackMenu: document.getElementById('attack-menu') !== null,
        notifsMenu: document.getElementById('notifs-menu') !== null,
        topLeftContainer: document.querySelector('.topleft-container') !== null,
        settingsContent: document.querySelector('.settings-content') !== null,
        inventoryRoot: document.querySelector('.inventory') !== null,
        loadingScreenVersion: document.querySelector('.loading-screen__version') !== null,
      },
    };
  }

  const report = {
    auditSchemaVersion: 2,
    versionAndAssets: auditVersionAndAssets(),
    inventoryCache: auditInventoryCache(),
    settings: auditJsonObjectKey('settings', SAFE_SETTINGS_PREVIEW_KEYS),
    mapConfig: auditJsonObjectKey('map-config', []),
    runtime: auditGlobalsAndDom(),
    svpRuntime: auditSvpRuntime(),
  };

  console.log('[SVP liveGameAudit]', JSON.stringify(report, null, 2));
  return report;
})();
