import {
  DEFAULT_INTERACTION_RANGE_METERS,
  getInteractionRangeMeters,
  resetInteractionRangeMetersForTest,
} from './gameConstants';
import {
  isGameScript,
  extractInteractionRangeMeters,
  applyPatches,
  EXPECTED_PATCHES_COUNT,
  installGameScriptPatcher,
} from './gameScriptPatcher';

// ── isGameScript ─────────────────────────────────────────────────────────────

describe('isGameScript', () => {
  test('returns true for game script element', () => {
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', 'script@0.6.0.7eda6a0935.1.js');
    expect(isGameScript(script)).toBe(true);
  });

  test('returns false for non-module script', () => {
    const script = document.createElement('script');
    script.setAttribute('src', 'script@0.6.0.7eda6a0935.1.js');
    expect(isGameScript(script)).toBe(false);
  });

  test('returns false for module script with different src', () => {
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', 'intel@0.6.0.abc123.js');
    expect(isGameScript(script)).toBe(false);
  });

  test('returns false for module script without src', () => {
    const script = document.createElement('script');
    script.type = 'module';
    expect(isGameScript(script)).toBe(false);
  });

  test('returns false for text node', () => {
    expect(isGameScript('some text')).toBe(false);
  });

  test('returns false for non-script element', () => {
    const div = document.createElement('div');
    expect(isGameScript(div)).toBe(false);
  });
});

// ── applyPatches ─────────────────────────────────────────────────────────────

describe('applyPatches', () => {
  test('applies showInfo patch when marker found', () => {
    const source = 'const x = 1; class Bitfield { }';
    const { result, appliedCount } = applyPatches(source);
    expect(result).toContain('window.showInfo = showInfo');
    expect(result).toContain('class Bitfield');
    expect(appliedCount).toBe(EXPECTED_PATCHES_COUNT);
  });

  test('returns original when marker not found', () => {
    const source = 'const x = 1; const y = 2;';
    const { result, appliedCount } = applyPatches(source);
    expect(result).toBe(source);
    expect(appliedCount).toBe(0);
  });

  test('expected patches count is positive', () => {
    expect(EXPECTED_PATCHES_COUNT).toBeGreaterThan(0);
  });
});

describe('extractInteractionRangeMeters', () => {
  test('extracts RANGE from formatted and compact declarations', () => {
    expect(extractInteractionRangeMeters('  const RANGE = 60\n  const LINES_LIMIT_OUT = 50')).toBe(
      60,
    );
    expect(extractInteractionRangeMeters('const RANGE=45;')).toBe(45);
  });

  test('returns null when RANGE declaration is missing or non-positive', () => {
    expect(extractInteractionRangeMeters('const OTHER_RANGE = 60;')).toBeNull();
    expect(extractInteractionRangeMeters('const RANGE = 0;')).toBeNull();
  });
});

// ── installGameScriptPatcher ─────────────────────────────────────────────────

describe('installGameScriptPatcher', () => {
  let originalAppend: Element['append'];
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalAppend = Element.prototype.append;
    originalFetch = globalThis.fetch;
    resetInteractionRangeMetersForTest();
  });

  afterEach(() => {
    // Восстановить оригинальный append на случай если тест не сработал
    Element.prototype.append = originalAppend;
    globalThis.fetch = originalFetch;
    resetInteractionRangeMetersForTest();
  });

  test('overrides Element.prototype.append', () => {
    installGameScriptPatcher();
    expect(Element.prototype.append).not.toBe(originalAppend);
    // Восстанавливаем
    Element.prototype.append = originalAppend;
  });

  test('restores original append after intercepting game script', () => {
    installGameScriptPatcher();

    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', 'script@0.6.0.test.js');

    // fetch не сработает в jsdom, но override должен восстановиться синхронно
    document.head.append(script);

    expect(Element.prototype.append).toBe(originalAppend);
  });

  test('passes non-game scripts through to original append', () => {
    installGameScriptPatcher();

    const div = document.createElement('div');
    div.id = 'patcher-test-passthrough';
    document.body.append(div);

    expect(document.getElementById('patcher-test-passthrough')).not.toBeNull();

    // Cleanup
    div.remove();
    Element.prototype.append = originalAppend;
  });

  test('updates interaction range from fetched game script and keeps fallback on fetch error', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue({
      text: () => Promise.resolve('const RANGE = 60;\nclass Bitfield {}'),
    });
    installGameScriptPatcher();

    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', 'script@0.7.3.test.js');
    document.head.append(script);

    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }

    expect(getInteractionRangeMeters()).toBe(60);
    const injected = Array.from(document.head.querySelectorAll('script')).find((element) =>
      element.textContent.includes('window.showInfo = showInfo'),
    );
    expect(injected).toBeDefined();
    injected?.remove();

    resetInteractionRangeMetersForTest();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('network error'));
    installGameScriptPatcher();

    const failingScript = document.createElement('script');
    failingScript.type = 'module';
    failingScript.setAttribute('src', 'script@0.7.3.fail.js');
    document.head.append(failingScript);

    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }

    expect(getInteractionRangeMeters()).toBe(DEFAULT_INTERACTION_RANGE_METERS);
    document.head.querySelector('script[src="script@0.7.3.fail.js"]')?.remove();
    consoleError.mockRestore();
  });
});
