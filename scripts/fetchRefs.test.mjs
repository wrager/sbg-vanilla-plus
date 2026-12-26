import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_URLS,
  extractGameScriptUrl,
  extractGameStylesUrl,
  extractGameVersion,
  extractI18nRevision,
  extractVendorUrls,
  fetchRefs,
  isCompleteGameSnapshotDir,
} from './fetchRefs.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const CACHE = resolve(ROOT, '.vite/fetch-refs-tests');

async function createTempDir(t) {
  await mkdir(CACHE, { recursive: true });
  const directory = await mkdtemp(resolve(CACHE, 'refs-'));
  t.after(async () => {
    assert.ok(directory.startsWith(`${CACHE}${sep}`));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function buildGameHtml({
  version = '0.7.2',
  scriptHash = '9f2ad60b06',
  styleHash = 'a1b2c3d4e5',
  olPath = '/packages/js/ol@10.6.0.js',
  toastifyJsPath = '/packages/js/toastify.js',
  toastifyCssPath = '/packages/css/toastify.css',
  i18nextPath = '/packages/js/i18next.js',
  i18nRevision = '14',
} = {}) {
  const olTag = olPath ? `<script src="${olPath}"></script>` : '';
  const i18nextTag = i18nextPath ? `<script src="${i18nextPath}"></script>` : '';
  const toastifyJsTag = toastifyJsPath ? `<script src="${toastifyJsPath}"></script>` : '';
  const toastifyCssTag = toastifyCssPath ? `<link rel="stylesheet" href="${toastifyCssPath}">` : '';
  return `<!doctype html>
<html>
  <head>
    ${toastifyCssTag}
    <link href="style@${version}.${styleHash}.css" rel="stylesheet">
    ${olTag}
    ${i18nextTag}
    ${toastifyJsTag}
  </head>
  <body>
    <div class="loading-screen__version"></div>
    <script>
      window.I18NRV = ${i18nRevision};
      const v='${version}',hs='${scriptHash}',hi='deadbeef00';
    </script>
  </body>
</html>`;
}

function createFakeFetch(routes) {
  return async (url) => {
    const bodyText = routes[url];
    if (bodyText === undefined) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response(bodyText, { status: 200 });
  };
}

function buildRoutesForVersion({
  version = '0.7.2',
  scriptHash = '9f2ad60b06',
  styleHash = 'a1b2c3d4e5',
  olFile = 'ol@10.6.0.js',
  olPath = olFile ? `/packages/js/${olFile}` : null,
  olSource = 'window.ol = { version: "10.6.0" };',
  scriptSource = `export const GAME_VERSION = "${version}";`,
  styleSource = `:root { --version: "${version}"; }`,
  i18nRevision = '14',
} = {}) {
  const html = buildGameHtml({
    version,
    scriptHash,
    styleHash,
    olPath,
    i18nRevision,
  });
  const routes = {
    [DEFAULT_URLS.gamePage]: html,
    [`https://sbg-game.ru/app/script@${version}.${scriptHash}.js`]: scriptSource,
    [`https://sbg-game.ru/app/style@${version}.${styleHash}.css`]: styleSource,
    [DEFAULT_URLS.i18nMeta]: JSON.stringify({ supported: ['en', 'ru'] }),
    [`https://sbg-game.ru/app/i18n/en.json?rev=${i18nRevision}`]: JSON.stringify({
      ok: `OK ${version}`,
    }),
    [`https://sbg-game.ru/app/i18n/ru.json?rev=${i18nRevision}`]: JSON.stringify({
      ok: `ОК ${version}`,
    }),
    [DEFAULT_URLS.toastifyBundle]: 'window.Toastify = function Toastify() {};',
    [DEFAULT_URLS.toastifyStyles]: '.toastify { display: block; }',
    [DEFAULT_URLS.i18nextBundle]: 'window.i18next = { t: (k) => k };',
    [DEFAULT_URLS.cuiSource]: '// cui source',
    [DEFAULT_URLS.euiRelease]: '// eui release',
    [DEFAULT_URLS.cuiRelease]: '// cui release',
  };
  if (olFile) {
    routes[`https://sbg-game.ru/packages/js/${olFile}`] = olSource;
  }
  return routes;
}

async function writeCompleteSnapshot(snapshotDir, version, extra = {}) {
  await mkdir(join(snapshotDir, 'i18n'), { recursive: true });
  await writeFile(join(snapshotDir, 'index.html'), buildGameHtml({ version }), 'utf8');
  await writeFile(
    join(snapshotDir, 'script.js'),
    extra.scriptSource ?? `export const GAME_VERSION = "${version}";\n`,
    'utf8',
  );
  await writeFile(
    join(snapshotDir, 'style.css'),
    extra.styleSource ?? `:root { --version: "${version}"; }\n`,
    'utf8',
  );
  await writeFile(
    join(snapshotDir, 'i18n', 'ru.json'),
    JSON.stringify({ ok: `ОК ${version}` }),
    'utf8',
  );
}

function createSilentLogger() {
  return {
    logs: [],
    warnings: [],
    errors: [],
    log(message) {
      this.logs.push(message);
    },
    warn(message) {
      this.warnings.push(message);
    },
    error(message) {
      this.errors.push(message);
    },
  };
}

async function fakeExtractZip(_zipUrl, destinationDir, subdir) {
  const target = subdir ? join(destinationDir, subdir) : destinationDir;
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'index.ts'), 'export const eui = true;\n', 'utf8');
}

test('extractors parse version, assets, i18n revision and dynamic vendor URLs without stale fallback', () => {
  const html = buildGameHtml({
    version: '0.7.3',
    scriptHash: '1122334455.1',
    styleHash: 'aabbccddeeff',
    olPath: '/packages/js/ol@10.7.0.js',
    toastifyJsPath: 'https://sbg-game.ru/packages/js/toastify@1.13.0.js',
    toastifyCssPath: '../packages/css/toastify@1.13.0.css',
    i18nextPath: '/packages/js/i18next@24.0.0.js',
    i18nRevision: '19',
  });

  assert.equal(extractGameVersion(html), '0.7.3');
  assert.equal(extractGameScriptUrl(html), 'script@0.7.3.1122334455.1.js');
  assert.equal(extractGameStylesUrl(html), 'style@0.7.3.aabbccddeeff.css');
  assert.equal(extractI18nRevision(html), '19');

  const vendors = extractVendorUrls(html);
  assert.deepEqual(vendors.urls, {
    olBundle: 'https://sbg-game.ru/packages/js/ol@10.7.0.js',
    toastifyBundle: 'https://sbg-game.ru/packages/js/toastify@1.13.0.js',
    toastifyStyles: 'https://sbg-game.ru/packages/css/toastify@1.13.0.css',
    i18nextBundle: 'https://sbg-game.ru/packages/js/i18next@24.0.0.js',
  });
  assert.deepEqual(vendors.sources, {
    olBundle: 'html',
    toastifyBundle: 'html',
    toastifyStyles: 'html',
    i18nextBundle: 'html',
  });

  const missingOl = extractVendorUrls(
    buildGameHtml({ version: '0.7.3', olPath: '/packages/js/openlayers-bundle.js' }),
  );
  assert.equal(missingOl.urls.olBundle, null);
  assert.equal(missingOl.sources.olBundle, 'missing');
});

test('fetchRefs migrates legacy layouts into refs/game/<version>, preserves extra folders and tracks stale manual dumps', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const primaryRefsDir = join(workspace, 'primary-refs');

  await writeCompleteSnapshot(join(primaryRefsDir, 'game_0.7.0'), '0.7.0');
  await writeCompleteSnapshot(join(refsDir, 'game'), '0.7.1');
  await mkdir(join(refsDir, 'game', 'css'), { recursive: true });
  await mkdir(join(refsDir, 'ol'), { recursive: true });
  await mkdir(join(refsDir, 'tooling', 'vite-plugin-monkey'), { recursive: true });
  await writeFile(
    join(refsDir, 'tooling', 'vite-plugin-monkey', 'note.md'),
    '# Custom reference\n',
    'utf8',
  );
  await writeFile(join(refsDir, 'ol', 'ol.js'), 'window.ol = { version: "10.6.0" };\n', 'utf8');
  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    ':root { --text: #111; }\n',
    'utf8',
  );
  await writeFile(join(refsDir, 'game', 'css', 'extra.css'), '.manual { color: red; }\n', 'utf8');

  const firstRun = await fetchRefs({
    refsDir,
    primaryRefsDir,
    fetchImpl: createFakeFetch(
      buildRoutesForVersion({
        version: '0.7.2',
        olFile: 'ol@10.7.0.js',
        olSource: 'window.ol = { version: "10.7.0" };',
      }),
    ),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(firstRun.failedCount, 0);
  assert.equal(firstRun.previousVersion, '0.7.1');
  assert.equal(firstRun.currentVersion, '0.7.2');
  assert.deepEqual(firstRun.snapshots, ['0.7.0', '0.7.1', '0.7.2']);
  assert.equal(existsSync(join(refsDir, 'game', 'index.html')), false);
  assert.equal(existsSync(join(refsDir, 'tooling', 'vite-plugin-monkey', 'note.md')), true);
  assert.equal(existsSync(join(refsDir, 'game', 'css', 'extra.css')), true);

  assert.match(await readFile(join(refsDir, 'game', '0.7.0', 'script.js'), 'utf8'), /0\.7\.0/);
  assert.match(await readFile(join(refsDir, 'game', '0.7.1', 'script.js'), 'utf8'), /0\.7\.1/);
  assert.match(
    await readFile(join(refsDir, 'game', '0.7.1', 'vendors', 'ol', 'ol.js'), 'utf8'),
    /10\.6\.0/,
  );
  assert.match(await readFile(join(refsDir, 'ol', 'ol.js'), 'utf8'), /10\.7\.0/);
  assert.match(
    await readFile(join(refsDir, 'game', '0.7.2', 'vendors', 'ol', 'ol.js'), 'utf8'),
    /10\.7\.0/,
  );

  const manifestAfterUpgrade = JSON.parse(
    await readFile(join(refsDir, 'game', '0.7.2', 'manifest.json'), 'utf8'),
  );
  assert.equal(manifestAfterUpgrade.version, '0.7.2');
  assert.equal(
    manifestAfterUpgrade.vendors['vendors/ol/ol.js'].url,
    'https://sbg-game.ru/packages/js/ol@10.7.0.js',
  );
  assert.deepEqual(manifestAfterUpgrade.manualDumps['css/variables.css'], {
    isStub: false,
    sha256: manifestAfterUpgrade.manualDumps['css/variables.css'].sha256,
    capturedForVersion: '0.7.1',
    stale: true,
  });
  assert.equal(manifestAfterUpgrade.manualDumps['dom/body.html'].isStub, true);
  assert.equal(firstRun.warnings.length, 1);
  assert.match(firstRun.warnings[0], /variables\.css.*0\.7\.1.*0\.7\.2/);

  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    ':root { --text: #222; --accent: #f80; }\n',
    'utf8',
  );
  const secondRun = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(
      buildRoutesForVersion({
        version: '0.7.2',
        olFile: 'ol@10.7.0.js',
        olSource: 'window.ol = { version: "10.7.0" };',
      }),
    ),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(secondRun.failedCount, 0);
  assert.equal(secondRun.warnings.length, 0);
  assert.equal(secondRun.gameManifest.manualDumps['css/variables.css'].capturedForVersion, '0.7.2');
  assert.equal(secondRun.gameManifest.manualDumps['css/variables.css'].stale, false);
  assert.equal(existsSync(join(refsDir, 'game', 'css', 'extra.css')), true);
});

test('repeated failed downloads do not create incomplete snapshots or corrupt manual dump version binding', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');

  await mkdir(join(refsDir, 'game', 'css'), { recursive: true });
  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    ':root { --text: #123456; }\n',
    'utf8',
  );

  const baselineRun = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.2' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });
  assert.equal(baselineRun.failedCount, 0);
  assert.equal(
    baselineRun.gameManifest.manualDumps['css/variables.css'].capturedForVersion,
    '0.7.2',
  );

  const brokenScriptRoutes = buildRoutesForVersion({ version: '0.7.3' });
  delete brokenScriptRoutes['https://sbg-game.ru/app/script@0.7.3.9f2ad60b06.js'];

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failedScriptRun = await fetchRefs({
      refsDir,
      primaryRefsDir: null,
      fetchImpl: createFakeFetch(brokenScriptRoutes),
      prettifyFile: () => {},
      beautifyFile: () => {},
      extractZip: fakeExtractZip,
      logger: createSilentLogger(),
    });
    assert.ok(failedScriptRun.failedCount > 0);
    assert.equal(existsSync(join(refsDir, 'game', '0.7.3')), false);
  }

  const brokenHtmlRoutes = buildRoutesForVersion({ version: '0.7.3' });
  delete brokenHtmlRoutes[DEFAULT_URLS.gamePage];
  const failedHtmlRun = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(brokenHtmlRoutes),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });
  assert.ok(failedHtmlRun.failedCount > 0);

  const manifest072 = JSON.parse(
    await readFile(join(refsDir, 'game', '0.7.2', 'manifest.json'), 'utf8'),
  );
  assert.equal(manifest072.manualDumps['css/variables.css'].capturedForVersion, '0.7.2');

  const upgrade074 = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.4' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(upgrade074.failedCount, 0);
  assert.deepEqual(upgrade074.snapshots, ['0.7.2', '0.7.4']);
  assert.equal(existsSync(join(refsDir, 'game', '0.7.3')), false);
  assert.equal(isCompleteGameSnapshotDir(join(refsDir, 'game', '0.7.2'), '0.7.2'), true);
  assert.equal(isCompleteGameSnapshotDir(join(refsDir, 'game', '0.7.4'), '0.7.4'), true);
  assert.equal(
    upgrade074.gameManifest.manualDumps['css/variables.css'].capturedForVersion,
    '0.7.2',
  );
  assert.equal(upgrade074.gameManifest.manualDumps['css/variables.css'].stale, true);
});

test('complete snapshot wins over an incomplete copy in both directions between primary and current worktree', async (t) => {
  const workspace = await createTempDir(t);

  // Сценарий А: неполный архив в основной копии, полный снимок в рабочей копии.
  const refsA = join(workspace, 'refs-a');
  const primaryA = join(workspace, 'primary-a');
  await mkdir(join(primaryA, 'game_0.7.2'), { recursive: true });
  await writeFile(
    join(primaryA, 'game_0.7.2', 'index.html'),
    buildGameHtml({ version: '0.7.2' }),
    'utf8',
  );
  await writeCompleteSnapshot(join(refsA, 'game', '0.7.2'), '0.7.2', {
    scriptSource: 'export const FULL_LOCAL = "0.7.2";\n',
  });

  const runA = await fetchRefs({
    refsDir: refsA,
    primaryRefsDir: primaryA,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.3' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });
  assert.equal(runA.failedCount, 0);
  assert.deepEqual(runA.snapshots, ['0.7.2', '0.7.3']);
  assert.match(await readFile(join(refsA, 'game', '0.7.2', 'script.js'), 'utf8'), /FULL_LOCAL/);

  // Сценарий Б: неполный снимок в рабочей копии, полный снимок в основной копии (включая плоский game/).
  const refsB = join(workspace, 'refs-b');
  const primaryB = join(workspace, 'primary-b');
  await mkdir(join(refsB, 'game', '0.7.2'), { recursive: true });
  await writeFile(
    join(refsB, 'game', '0.7.2', 'index.html'),
    buildGameHtml({ version: '0.7.2' }),
    'utf8',
  );
  await writeCompleteSnapshot(join(primaryB, 'game'), '0.7.2', {
    scriptSource: 'export const FULL_PRIMARY = "0.7.2";\n',
  });

  const runB = await fetchRefs({
    refsDir: refsB,
    primaryRefsDir: primaryB,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.3' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });
  assert.equal(runB.failedCount, 0);
  assert.deepEqual(runB.snapshots, ['0.7.2', '0.7.3']);
  assert.match(await readFile(join(refsB, 'game', '0.7.2', 'script.js'), 'utf8'), /FULL_PRIMARY/);
});

test('unrecognized vendor script URL skips stale fallback download while saving the game snapshot', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');

  await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.2' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  const routes073 = buildRoutesForVersion({
    version: '0.7.3',
    olFile: null,
    olPath: '/packages/js/custom-map-engine.js',
  });
  // Даже если старый адрес ol@10.6.0.js по-прежнему отвечает 200 OK на сервере, качать его нельзя.
  routes073[DEFAULT_URLS.olBundle] = 'window.ol = { version: "10.6.0-stale" };';

  const result = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(routes073),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(result.failedCount, 0);
  assert.equal(result.gameManifest.vendorSources.olBundle, 'missing');
  assert.equal(existsSync(join(refsDir, 'game', '0.7.3', 'vendors', 'ol', 'ol.js')), false);
  assert.equal(existsSync(join(refsDir, 'ol', 'ol.js')), false);
  assert.equal(isCompleteGameSnapshotDir(join(refsDir, 'game', '0.7.3'), '0.7.3'), true);
  assert.ok(result.warnings.some((warning) => /OpenLayers/.test(warning)));
});

test('archive import isolates single-archive copy errors and cleans leftover .tmp data from interrupted runs', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const primaryRefsDir = join(workspace, 'primary-refs');

  // Оставляем устаревший файл в refs/.tmp от прерванного предыдущего запуска.
  await mkdir(join(refsDir, '.tmp', 'stage', 'game'), { recursive: true });
  await writeFile(
    join(refsDir, '.tmp', 'stage', 'game', 'stale.js'),
    'stale-from-previous-run',
    'utf8',
  );

  // Архив 0.7.1 обрывается посередине копирования на файле внутри vendors/, уже после копирования основных файлов.
  await writeCompleteSnapshot(join(primaryRefsDir, 'game_0.7.1'), '0.7.1');
  await mkdir(join(primaryRefsDir, 'game_0.7.1', 'vendors', 'ol'), { recursive: true });
  await writeFile(
    join(primaryRefsDir, 'game_0.7.1', 'vendors', 'ol', 'ol.js'),
    'window.ol = {};\n',
    'utf8',
  );
  await writeCompleteSnapshot(join(primaryRefsDir, 'game_0.7.2'), '0.7.2');

  const result = await fetchRefs({
    refsDir,
    primaryRefsDir,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.3' })),
    copyFileImpl: async (source, destination) => {
      if (source.includes('game_0.7.1') && source.endsWith('ol.js')) {
        throw new Error('Simulated mid-archive read error');
      }
      return copyFile(source, destination);
    },
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(result.failedCount, 0);
  assert.equal(existsSync(join(refsDir, 'game', '0.7.1')), false);
  assert.equal(isCompleteGameSnapshotDir(join(refsDir, 'game', '0.7.2'), '0.7.2'), true);
  assert.equal(isCompleteGameSnapshotDir(join(refsDir, 'game', '0.7.3'), '0.7.3'), true);
  assert.equal(existsSync(join(refsDir, 'game', '0.7.3', 'stale.js')), false);
  assert.equal(existsSync(join(refsDir, '.tmp')), false);
});

test('fetchRefs recognizes legacy Unicode-arrow and pre-style.css manual dump stubs as stubs without false staleness warnings', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const arrow = '\u2192';

  await writeCompleteSnapshot(join(refsDir, 'game', '0.7.2'), '0.7.2');
  await mkdir(join(refsDir, 'game', 'dom'), { recursive: true });
  await mkdir(join(refsDir, 'game', 'css'), { recursive: true });
  await writeFile(
    join(refsDir, 'game', 'dom', 'body.html'),
    [
      '<!--',
      '  Rendered DOM of the game page.',
      '  How to get:',
      '  1. Open https://sbg-game.ru/app/ in browser',
      `  2. Open DevTools ${arrow} Elements`,
      `  3. Right-click <body> ${arrow} Copy ${arrow} Copy outerHTML`,
      '  4. Replace this file contents with the result',
      '-->',
      '',
    ].join('\r\n'),
    'utf8',
  );
  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    [
      '/*',
      ' * :root CSS custom properties of the game.',
      ' * Variables are set dynamically via JS, so they cannot be extracted automatically.',
      ' * How to get:',
      ' * 1. Open https://sbg-game.ru/app/ in browser',
      ` * 2. Open DevTools ${arrow} Console`,
      " * 3. Run: console.log([...document.styleSheets].flatMap(s => { try { return [...s.cssRules] } catch { return [] } }).filter(r => r.selectorText?.startsWith(':root')).map(r => r.cssText).join('\\n'))",
      ' * 4. Replace this file contents with the result',
      ' */',
      '',
    ].join('\r\n'),
    'utf8',
  );

  const result = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.3' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.equal(result.failedCount, 0);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.gameManifest.manualDumps['dom/body.html'].isStub, true);
  assert.equal(result.gameManifest.manualDumps['dom/body.html'].stale, false);
  assert.equal(result.gameManifest.manualDumps['css/variables.css'].isStub, true);
  assert.equal(result.gameManifest.manualDumps['css/variables.css'].stale, false);

  await rm(join(refsDir, 'game', 'css', 'variables.css'), { force: true });
  const freshStubRun = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.3' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });
  assert.equal(freshStubRun.gameManifest.manualDumps['css/variables.css'].isStub, true);
  assert.match(
    await readFile(join(refsDir, 'game', 'css', 'variables.css'), 'utf8'),
    /refs\/game\/<version>\/style\.css/,
  );
});
