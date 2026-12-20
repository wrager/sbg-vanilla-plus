import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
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

function runAudit(items: unknown[]) {
  const getItem = jest.fn((key: string) => {
    if (key === INVENTORY_CACHE_KEY) return JSON.stringify(items);
    if (key === 'auth') return 'secret-token';
    return null;
  });
  const log = jest.fn();
  const report: unknown = AUDIT.runInNewContext({
    window: {},
    document,
    location,
    URL,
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
