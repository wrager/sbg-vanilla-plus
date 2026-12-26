import { readFileSync } from 'node:fs';
import { createContext, runInContext, Script } from 'node:vm';
import {
  INVENTORY_CACHE_KEY,
  isProtectionFlagSupportAvailable,
  isReferenceProtectionBlocked,
} from './inventoryCache';
import {
  isInventoryBroom,
  isInventoryCatalyser,
  isInventoryCore,
  isInventoryItem,
  isInventoryReference,
  isInventoryReferenceFull,
} from './inventoryTypes';

const AUDIT = new Script(
  readFileSync('.agents/skills/sbg-adapt-game/scripts/liveGameAudit.js', 'utf8'),
);

interface IAuditPage {
  hash?: string;
  resources?: string[];
  readSession?: (key: string) => string | null;
  showInfo?: () => void;
}

function runAudit(items: unknown[], page: IAuditPage = {}) {
  const getItem = jest.fn((key: string) => {
    if (key === INVENTORY_CACHE_KEY) return JSON.stringify(items);
    if (key === 'auth') return 'secret-token';
    return null;
  });
  const log = jest.fn();
  const pageLocation = {
    href: `${location.origin}/app/${page.hash ?? ''}`,
    origin: location.origin,
    hash: page.hash ?? '',
  };
  const report: unknown = AUDIT.runInNewContext({
    window: { showInfo: page.showInfo },
    document,
    location: pageLocation,
    URL,
    performance: {
      getEntriesByType: (type: string) =>
        type === 'resource' ? (page.resources?.map((name) => ({ name })) ?? []) : [],
    },
    sessionStorage: { getItem: page.readSession ?? (() => null) },
    localStorage: { getItem },
    console: { log },
  });
  return { report, log, getItem };
}

describe('liveGameAudit', () => {
  const reference = {
    g: 'private-stack-guid',
    t: 3,
    l: 'private-point-guid',
    a: 2,
    f: null,
    c: [55.123456, 37.654321],
    ti: 'private-point-title',
  };
  const core = { g: 'core', t: 1, l: 3, a: 1 };

  it('distinguishes disabled SVP from game globals after the game removes the hash', () => {
    document.body.innerHTML =
      '<div id="map"><div class="region-picker ol-unselectable ol-control"></div></div><span id="self-info__inv"></span><span id="self-info__inv-lim"></span>';
    const { report, log } = runAudit([], {
      readSession: (key) => (key === 'svp_disabled' ? '1' : null),
      resources: [
        `${location.origin}/api/inventory?private-query`,
        `${location.origin}/app/script@0.7.2.9f2ad60b06.js`,
      ],
    });
    expect(report).toMatchObject({
      versionAndAssets: {
        inventoryFetchedInSession: true,
        observedGameResources: ['script@0.7.2.9f2ad60b06.js'],
      },
      svpRuntime: {
        svpActive: false,
        killswitchActive: true,
        svpDomPresent: false,
        settingsEntryPresent: false,
        windowShowInfo: 'undefined',
      },
      runtime: {
        domAnchors: {
          mapRoot: true,
          regionPicker: true,
          selfInventoryCounter: true,
          selfInventoryLimit: true,
        },
      },
    });
    expect(report).not.toHaveProperty('runtime.globals.windowShowInfo');
    expect(JSON.stringify([report, log.mock.calls])).not.toContain('private-query');
  });

  it('reports SVP markers without calling showInfo or counting unrelated resources', () => {
    document.body.innerHTML = '<div id="svp-game-settings-entry"></div>';
    const showInfo = jest.fn();
    const { report } = runAudit([], {
      showInfo,
      resources: [
        'https://other.invalid/api/inventory',
        `${location.origin}/api/inventory/history`,
        `${location.origin}/api/self?next=/api/inventory`,
      ],
    });
    expect(report).toMatchObject({
      versionAndAssets: { inventoryFetchedInSession: false },
      svpRuntime: {
        svpActive: true,
        killswitchActive: false,
        svpDomPresent: true,
        settingsEntryPresent: true,
        windowShowInfo: 'function',
      },
      runtime: {
        domAnchors: {
          mapRoot: false,
          regionPicker: false,
          selfInventoryCounter: false,
          selfInventoryLimit: false,
        },
      },
    });
    expect(showInfo).not.toHaveBeenCalled();
  });

  it('leaves the SVP switch unknown if session storage is inaccessible', () => {
    const { report } = runAudit([], {
      readSession() {
        throw new Error('Storage disabled');
      },
    });
    expect(report).toMatchObject({ svpRuntime: { killswitchActive: null } });
  });

  it('treats a clean browser without SVP installed as svpActive=false even when killswitchActive=false', () => {
    const { report } = runAudit([]);
    expect(report).toMatchObject({
      svpRuntime: {
        svpActive: false,
        killswitchActive: false,
        svpDomPresent: false,
        settingsEntryPresent: false,
        windowShowInfo: 'undefined',
      },
    });

    const withHash = runAudit([], { hash: '#svp-disabled=1' });
    expect(withHash.report).toMatchObject({
      svpRuntime: {
        svpActive: false,
        killswitchActive: true,
        svpDomPresent: false,
      },
    });
  });

  it('detects active SVP via injected svp-* styles even when settings entry and showInfo anchors broke', () => {
    const style = document.createElement('style');
    style.id = 'svp-loading-screen-flavor';
    document.head.appendChild(style);

    const { report } = runAudit([]);
    expect(report).toMatchObject({
      svpRuntime: {
        svpActive: true,
        svpDomPresent: true,
        settingsEntryPresent: false,
        windowShowInfo: 'undefined',
      },
    });
  });

  it('extracts asset basenames in ES2020 WebViews where Array.prototype.at is unavailable', () => {
    const scriptElement = document.createElement('script');
    scriptElement.src = `${location.origin}/packages/js/ol@10.6.0.js`;
    document.head.appendChild(scriptElement);

    const context = createContext({
      window: {},
      document,
      location: {
        href: `${location.origin}/app/`,
        origin: location.origin,
        hash: '',
      },
      URL,
      performance: {
        getEntriesByType: (type: string) =>
          type === 'resource'
            ? [{ name: `${location.origin}/app/script@0.7.2.9f2ad60b06.js` }]
            : [],
      },
      sessionStorage: { getItem: () => null },
      localStorage: { getItem: () => '[]' },
      console: { log: jest.fn() },
    });
    runInContext('delete Array.prototype.at; delete String.prototype.at;', context);

    const report: unknown = AUDIT.runInContext(context);
    expect(report).toMatchObject({
      versionAndAssets: {
        domScripts: ['ol@10.6.0.js'],
        observedGameResources: ['script@0.7.2.9f2ad60b06.js'],
      },
    });
  });

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it.each([
    { scenario: 'empty inventory', items: [] },
    { scenario: 'unmarked key', items: [reference] },
    {
      scenario: 'known flags',
      items: [0, 1, 2, 3].map((f) => ({ ...reference, f })),
    },
    { scenario: 'missing flag', items: [{ ...reference, f: undefined }] },
    { scenario: 'unknown bit', items: [{ ...reference, f: 4 }] },
    { scenario: 'invalid coordinates', items: [{ ...reference, c: [1] }] },
    { scenario: 'non-finite amount', items: [{ ...reference, a: Number.NaN }] },
    {
      scenario: 'valid and malformed keys',
      items: [reference, { ...reference, f: 'lock' }],
    },
    {
      scenario: 'null entry next to a valid key',
      items: [reference, null],
    },
    {
      scenario: 'other item types without keys',
      items: [core, { ...core, t: 2 }, { ...core, t: 4 }, { ...core, t: 6 }],
    },
    {
      scenario: 'other item types and malformed entries',
      items: [core, { ...core, t: 2 }, { ...core, t: 4 }, { ...core, t: 6 }, null],
    },
  ])('matches the inventory parsers for $scenario', ({ items }) => {
    const { report } = runAudit(items);
    const matchedInventoryItem = items.filter(isInventoryItem).length;
    expect(report).toMatchObject({
      inventoryCache: {
        status: 'ok',
        svpParsers: {
          matchedInventoryItem,
          unmatchedEntries: items.length - matchedInventoryItem,
          cores: { validCount: items.filter(isInventoryCore).length },
          catalysers: { validCount: items.filter(isInventoryCatalyser).length },
          brooms: { validCount: items.filter(isInventoryBroom).length },
          references: {
            validBasicCount: items.filter(isInventoryReference).length,
            validFullCount: items.filter(isInventoryReferenceFull).length,
            protectionFlagSupportAvailable: isProtectionFlagSupportAvailable(items),
            referenceProtectionBlocked: isReferenceProtectionBlocked(items),
          },
        },
      },
    });
  });

  it('handles built-in prototype property names without mutating page prototypes', () => {
    const rawInventoryJson =
      '[{"t":6,"toString":1,"constructor":true,"valueOf":null,"hasOwnProperty":"secret","__proto__":"proto-val"}]';
    const rawSettingsJson = '{"lang":"ru","toString":"dark","__proto__":{"polluted":true}}';

    const context = createContext({
      window: {},
      document,
      location: {
        href: `${location.origin}/app/`,
        origin: location.origin,
        hash: '',
      },
      URL,
      performance: { getEntriesByType: () => [] },
      sessionStorage: { getItem: () => null },
      localStorage: {
        getItem: (key: string) => {
          if (key === INVENTORY_CACHE_KEY) return rawInventoryJson;
          if (key === 'settings') return rawSettingsJson;
          if (key === 'auth') return 'secret-token';
          return null;
        },
      },
      console: { log: jest.fn() },
    });

    const report: unknown = AUDIT.runInContext(context);
    const serialized = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
    expect(serialized).toMatchObject({
      inventoryCache: {
        status: 'ok',
        byType: {
          't:int:6': {
            count: 1,
            fieldTypes: {
              t: { int: 1 },
              toString: { int: 1 },
              constructor: { boolean: 1 },
              valueOf: { null: 1 },
              hasOwnProperty: { string: 1 },
              ['__proto__']: { string: 1 },
            },
          },
        },
      },
      settings: {
        status: 'ok',
        fieldTypes: {
          lang: 'string',
          toString: 'string',
          ['__proto__']: 'object',
        },
        safePreview: { lang: 'ru' },
      },
    });
    expect(runInContext('Object.keys(Object.prototype).length', context)).toBe(0);
    expect(runInContext('Object.keys(Function.prototype.toString).length', context)).toBe(0);
    expect(runInContext('({}).polluted === undefined', context)).toBe(true);
    expect(JSON.stringify(serialized)).not.toContain('secret');
  });

  it('reports unknown types and flags without reading auth or exposing private values', () => {
    const { report, log, getItem } = runAudit([
      { ...reference, f: 4 },
      { ...reference, t: 6 },
      { ...reference, t: 'private-type' },
    ]);
    expect(report).toMatchObject({
      inventoryCache: {
        svpParsers: {
          unmatchedByType: { 't:int:6': 1, 't:string:': 1 },
          references: { flagDistribution: { 'int:4': 1 } },
        },
      },
    });
    expect(getItem).not.toHaveBeenCalledWith('auth');
    expect(log).toHaveBeenCalledWith('[SVP liveGameAudit]', JSON.stringify(report, null, 2));
    const output = JSON.stringify([report, log.mock.calls]);
    const privateValues = [reference.g, reference.l, reference.ti, ...reference.c];
    for (const value of ['secret-token', 'private-type', ...privateValues]) {
      expect(output).not.toContain(String(value));
    }
  });
});
