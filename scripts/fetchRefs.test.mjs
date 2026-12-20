import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  return `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="${toastifyCssPath}">
    <link href="style@${version}.${styleHash}.css" rel="stylesheet">
    <script src="${olPath}"></script>
    <script src="${i18nextPath}"></script>
    <script src="${toastifyJsPath}"></script>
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
  olSource = 'window.ol = { version: "10.6.0" };',
  scriptSource = `export const GAME_VERSION = "${version}";`,
  styleSource = `:root { --version: "${version}"; }`,
  i18nRevision = '14',
} = {}) {
  const html = buildGameHtml({
    version,
    scriptHash,
    styleHash,
    olPath: `/packages/js/${olFile}`,
    i18nRevision,
  });
  return {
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
    [`https://sbg-game.ru/packages/js/${olFile}`]: olSource,
    [DEFAULT_URLS.toastifyBundle]: 'window.Toastify = function Toastify() {};',
    [DEFAULT_URLS.toastifyStyles]: '.toastify { display: block; }',
    [DEFAULT_URLS.i18nextBundle]: 'window.i18next = { t: (k) => k };',
    [DEFAULT_URLS.cuiSource]: '// cui source',
    [DEFAULT_URLS.euiRelease]: '// eui release',
    [DEFAULT_URLS.cuiRelease]: '// cui release',
  };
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

test('extractors parse version, assets, i18n revision and dynamic vendor URLs from game HTML', () => {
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
});

test('fetchRefs archives legacy unversioned refs/game before upgrading, versions vendors and flags stale manual dumps', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const primaryRefsDir = join(workspace, 'primary-refs');

  await mkdir(join(primaryRefsDir, 'game_0.7.0'), { recursive: true });
  await writeFile(
    join(primaryRefsDir, 'game_0.7.0', 'script.js'),
    'export const GAME_VERSION = "0.7.0";\n',
    'utf8',
  );

  await mkdir(join(refsDir, 'game', 'css'), { recursive: true });
  await mkdir(join(refsDir, 'ol'), { recursive: true });
  await writeFile(
    join(refsDir, 'game', 'index.html'),
    buildGameHtml({ version: '0.7.1', olPath: '/packages/js/ol@10.6.0.js' }),
    'utf8',
  );
  await writeFile(
    join(refsDir, 'game', 'script.js'),
    'export const GAME_VERSION = "0.7.1";\n',
    'utf8',
  );
  await writeFile(join(refsDir, 'ol', 'ol.js'), 'window.ol = { version: "10.6.0" };\n', 'utf8');
  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    ':root { --text: #111; }\n',
    'utf8',
  );

  const logger1 = createSilentLogger();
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
    logger: logger1,
  });

  assert.equal(firstRun.failedCount, 0);
  assert.equal(firstRun.previousVersion, '0.7.1');
  assert.equal(firstRun.currentVersion, '0.7.2');
  assert.deepEqual(firstRun.snapshots, ['game_0.7.0', 'game_0.7.1', 'game_0.7.2']);

  assert.match(await readFile(join(refsDir, 'game_0.7.1', 'script.js'), 'utf8'), /0\.7\.1/);
  assert.match(
    await readFile(join(refsDir, 'game_0.7.1', 'vendors', 'ol', 'ol.js'), 'utf8'),
    /10\.6\.0/,
  );

  assert.match(await readFile(join(refsDir, 'ol', 'ol.js'), 'utf8'), /10\.7\.0/);
  assert.match(await readFile(join(refsDir, 'game', 'vendors', 'ol', 'ol.js'), 'utf8'), /10\.7\.0/);
  assert.match(
    await readFile(join(refsDir, 'game_0.7.2', 'vendors', 'ol', 'ol.js'), 'utf8'),
    /10\.7\.0/,
  );

  const manifestAfterUpgrade = JSON.parse(
    await readFile(join(refsDir, 'game', 'manifest.json'), 'utf8'),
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
  assert.equal(manifestAfterUpgrade.manualDumps['dom/body.html'].stale, false);
  assert.equal(firstRun.warnings.length, 1);
  assert.match(firstRun.warnings[0], /variables\.css.*0\.7\.1.*0\.7\.2/);

  await writeFile(
    join(refsDir, 'game', 'css', 'variables.css'),
    ':root { --text: #222; --accent: #f80; }\n',
    'utf8',
  );
  const logger2 = createSilentLogger();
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
    logger: logger2,
  });

  assert.equal(secondRun.failedCount, 0);
  assert.equal(secondRun.warnings.length, 0);
  assert.equal(secondRun.gameManifest.manualDumps['css/variables.css'].capturedForVersion, '0.7.2');
  assert.equal(secondRun.gameManifest.manualDumps['css/variables.css'].stale, false);
  assert.match(await readFile(join(refsDir, 'game_0.7.1', 'script.js'), 'utf8'), /0\.7\.1/);
});

test('fetchRefs does not overwrite a complete game_<version> snapshot when a game asset download fails', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const logger = createSilentLogger();

  await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(buildRoutesForVersion({ version: '0.7.2' })),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger,
  });
  assert.equal(existsSync(join(refsDir, 'game_0.7.2', 'script.js')), true);

  const brokenRoutes = buildRoutesForVersion({ version: '0.7.3' });
  delete brokenRoutes['https://sbg-game.ru/app/script@0.7.3.9f2ad60b06.js'];

  const failedRun = await fetchRefs({
    refsDir,
    primaryRefsDir: null,
    fetchImpl: createFakeFetch(brokenRoutes),
    prettifyFile: () => {},
    beautifyFile: () => {},
    extractZip: fakeExtractZip,
    logger: createSilentLogger(),
  });

  assert.ok(failedRun.failedCount > 0);
  assert.equal(existsSync(join(refsDir, 'game_0.7.2', 'script.js')), true);
  assert.equal(existsSync(join(refsDir, 'game_0.7.3')), false);
});

test('fetchRefs recognizes legacy Unicode-arrow manual dump stubs as stubs without false staleness warnings', async (t) => {
  const workspace = await createTempDir(t);
  const refsDir = join(workspace, 'refs');
  const arrow = '\u2192';

  await mkdir(join(refsDir, 'game', 'dom'), { recursive: true });
  await mkdir(join(refsDir, 'game', 'css'), { recursive: true });
  await writeFile(join(refsDir, 'game', 'index.html'), buildGameHtml({ version: '0.7.2' }), 'utf8');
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
});
