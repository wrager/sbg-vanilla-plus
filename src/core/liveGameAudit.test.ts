import { readFileSync } from 'node:fs';
import { createContext, runInContext, Script } from 'node:vm';
import { INVENTORY_CACHE_KEY, isProtectionFlagSupportAvailable } from './inventoryCache';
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
      '<span id="self-info__inv"></span><span id="self-info__inv-lim"></span>';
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
      runtime: { domAnchors: { selfInventoryCounter: true, selfInventoryLimit: true } },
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
      runtime: { domAnchors: { selfInventoryCounter: false, selfInventoryLimit: false } },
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
    { scenario: 'unmarked key', items: [reference], strict: true },
    {
      scenario: 'known flags',
      items: [0, 1, 2, 3].map((f) => ({ ...reference, f })),
      strict: true,
    },
    { scenario: 'missing flag', items: [{ ...reference, f: undefined }], strict: false },
    { scenario: 'unknown bit', items: [{ ...reference, f: 4 }], strict: false },
    { scenario: 'invalid coordinates', items: [{ ...reference, c: [1] }], strict: true },
    {
      scenario: 'valid and malformed keys',
      items: [reference, { ...reference, f: 'lock' }],
      strict: false,
    },
    {
      scenario: 'other item types and malformed entries',
      items: [core, { ...core, t: 2 }, { ...core, t: 4 }, { ...core, t: 6 }, null],
      strict: false,
    },
  ])('matches the inventory parsers for $scenario', ({ items, strict }) => {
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
            protectionSupportCurrent: isProtectionFlagSupportAvailable(items),
            protectionSupportStrictRawWhitelist: strict,
          },
        },
      },
    });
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
