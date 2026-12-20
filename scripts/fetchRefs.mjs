import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const REFS = join(ROOT, 'refs');

export const DEFAULT_URLS = {
  euiZipball: 'https://api.github.com/repos/egorantonov/sbg-enhanced/zipball',
  cuiSource:
    'https://raw.githubusercontent.com/egorantonov/sbg-enhanced/master/scripts/cui.user.js',
  euiRelease: 'https://github.com/egorantonov/sbg-enhanced/releases/latest/download/eui.user.js',
  cuiRelease: 'https://github.com/egorantonov/sbg-enhanced/releases/latest/download/cui.user.js',
  olBundle: 'https://sbg-game.ru/packages/js/ol@10.6.0.js',
  toastifyBundle: 'https://sbg-game.ru/packages/js/toastify.js',
  toastifyStyles: 'https://sbg-game.ru/packages/css/toastify.css',
  i18nextBundle: 'https://sbg-game.ru/packages/js/i18next.js',
  i18nMeta: 'https://sbg-game.ru/i18n/meta.json',
  gamePage: 'https://sbg-game.ru/app/',
};

const BODY_HTML_STUB = [
  '<!--',
  '  Rendered DOM of the game page.',
  '  How to get:',
  '  1. Open https://sbg-game.ru/app/ in browser',
  '  2. Open DevTools -> Elements',
  '  3. Right-click <body> -> Copy -> Copy outerHTML',
  '  4. Replace this file contents with the result',
  '-->',
  '',
].join('\n');

const VARIABLES_CSS_STUB = [
  '/*',
  ' * :root CSS custom properties of the game.',
  ' * Variables are set dynamically via JS, so they cannot be extracted automatically.',
  ' * How to get:',
  ' * 1. Open https://sbg-game.ru/app/ in browser',
  ' * 2. Open DevTools -> Console',
  " * 3. Run: console.log([...document.styleSheets].flatMap(s => { try { return [...s.cssRules] } catch { return [] } }).filter(r => r.selectorText?.startsWith(':root')).map(r => r.cssText).join('\\n'))",
  ' * 4. Replace this file contents with the result',
  ' */',
  '',
].join('\n');

const SAFE_VERSION_PATTERN = /^\d+(?:\.\d+)+$/;

function toSlash(windowsPath) {
  return windowsPath.replace(/\\/g, '/');
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n');
}

function sha256Text(text) {
  return createHash('sha256').update(normalizeLineEndings(text), 'utf8').digest('hex');
}

async function sha256File(filePath) {
  const buffer = await readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
}

function readTextIfExists(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  const raw = readTextIfExists(filePath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchUrlWith(fetchImpl, url) {
  const headers = { 'User-Agent': 'sbg-vanilla-plus-refs-fetcher' };
  const response = await fetchImpl(url, { redirect: 'follow', headers });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

async function downloadFileWith(fetchImpl, url, destination) {
  const response = await fetchUrlWith(fetchImpl, url);
  const body = response.body;
  if (!body) throw new Error(`Empty body for ${url}`);
  await mkdir(dirname(destination), { recursive: true });
  const nodeStream = Readable.fromWeb(body);
  await pipeline(nodeStream, createWriteStream(destination));
}

function prettify(filePath, parser = 'babel', logger = console) {
  try {
    execSync(`npx prettier --write --parser ${parser} "${toSlash(filePath)}"`, {
      cwd: ROOT,
      stdio: 'pipe',
    });
  } catch (error) {
    logger.warn(`  Warning: prettier failed for ${basename(filePath)}: ${error.message}`);
  }
}

function beautify(filePath, logger = console) {
  // Prettier не разбивает однострочные UMD-бандлы вроде OpenLayers на читаемые строки.
  try {
    execSync(`npx js-beautify -f "${toSlash(filePath)}" -o "${toSlash(filePath)}"`, {
      cwd: ROOT,
      stdio: 'pipe',
    });
  } catch (error) {
    logger.warn(`  Warning: js-beautify failed for ${basename(filePath)}: ${error.message}`);
  }
}

async function downloadAndExtractZip(fetchImpl, tempDir, zipUrl, destinationDir, subdir, files) {
  // Expand-Archive обходит ошибку tar на Windows из-за двоеточия в букве диска.
  await mkdir(tempDir, { recursive: true });
  const zipPath = join(tempDir, `archive-${Date.now()}.zip`);

  await downloadFileWith(fetchImpl, zipUrl, zipPath);
  await mkdir(destinationDir, { recursive: true });

  const extractDir = join(tempDir, `extract-${Date.now()}`);
  await mkdir(extractDir, { recursive: true });
  execSync(
    `powershell -NoProfile -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${extractDir}' -Force"`,
    { stdio: 'pipe' },
  );

  const entries = readdirSync(extractDir);
  if (entries.length === 0) throw new Error('Empty archive');
  const archiveRoot = join(extractDir, entries[0]);

  if (subdir) {
    const source = join(archiveRoot, subdir);
    if (existsSync(source)) {
      await copyRecursive(source, join(destinationDir, subdir));
    } else {
      const available = readdirSync(archiveRoot).join(', ');
      throw new Error(`Subdirectory "${subdir}" not found. Available: ${available}`);
    }
  } else if (files) {
    for (const file of files) {
      const source = join(archiveRoot, file);
      if (existsSync(source)) {
        await copyFile(source, join(destinationDir, file));
      }
    }
  }

  await rm(zipPath, { force: true });
  await rm(extractDir, { recursive: true, force: true });
}

async function copyRecursive(source, destination) {
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyRecursive(sourcePath, destinationPath);
    } else {
      await copyFile(sourcePath, destinationPath);
    }
  }
}

export function extractGameVersion(html) {
  const inlineVersion = html.match(/const\s+v\s*=\s*'(\d+(?:\.\d+)+)'/);
  if (inlineVersion) return inlineVersion[1];

  const assetVersion = html.match(/(?:script|intel|style)@(\d+(?:\.\d+)+)\.[a-f0-9.]+\.(?:js|css)/);
  return assetVersion ? assetVersion[1] : null;
}

export function extractGameScriptUrl(html) {
  // Загрузчик страницы собирает адрес из const v='0.7.2',hs='<hash>' для мобильного клиента (script@...).
  const versionMatch = html.match(/const\s+v\s*=\s*'([\d.]+)'\s*,\s*hs\s*=\s*'([^']+)'/);
  if (versionMatch) {
    return `script@${versionMatch[1]}.${versionMatch[2]}.js`;
  }

  const fallback = html.match(/((?:script|intel)@[\d.]+\.[a-f0-9.]+\.js)/);
  return fallback ? fallback[1] : null;
}

export function extractGameStylesUrl(html) {
  for (const match of html.matchAll(/<link\b[^>]*\bhref\s*=\s*['"]([^'"]+)['"][^>]*>/gi)) {
    if (/style@[\d.]+\.[a-f0-9.]+\.css/i.test(match[1])) {
      return match[1];
    }
  }
  const fallback = html.match(/href=['"]([^'"]*style@[\d.]+\.[a-f0-9.]+\.css)['"]/);
  return fallback ? fallback[1] : null;
}

export function extractI18nRevision(html) {
  const match = html.match(/window\.I18NRV\s*=\s*(\d+)/);
  return match ? match[1] : null;
}

/**
 * Извлекает фактические адреса OpenLayers, Toastify и i18next из HTML страницы игры,
 * чтобы обновление версии пакета на странице не подменялось старым захардкоженным URL.
 */
export function extractVendorUrls(
  html,
  gamePageUrl = DEFAULT_URLS.gamePage,
  fallbackUrls = DEFAULT_URLS,
) {
  const resolved = {
    olBundle: fallbackUrls.olBundle,
    toastifyBundle: fallbackUrls.toastifyBundle,
    toastifyStyles: fallbackUrls.toastifyStyles,
    i18nextBundle: fallbackUrls.i18nextBundle,
  };
  const sources = {
    olBundle: 'fallback',
    toastifyBundle: 'fallback',
    toastifyStyles: 'fallback',
    i18nextBundle: 'fallback',
  };

  for (const match of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"][^>]*>/gi)) {
    try {
      const parsedUrl = new URL(match[1], gamePageUrl);
      const fileName = posix.basename(parsedUrl.pathname);
      if (/^ol(?:@[\w.-]+)?\.js$/i.test(fileName)) {
        resolved.olBundle = parsedUrl.href;
        sources.olBundle = 'html';
      } else if (/^toastify(?:@[\w.-]+)?\.js$/i.test(fileName)) {
        resolved.toastifyBundle = parsedUrl.href;
        sources.toastifyBundle = 'html';
      } else if (/^i18next(?:@[\w.-]+)?\.js$/i.test(fileName)) {
        resolved.i18nextBundle = parsedUrl.href;
        sources.i18nextBundle = 'html';
      }
    } catch {
      // Некорректный атрибут src пропускаем, сохраняя fallback-адрес.
    }
  }

  for (const match of html.matchAll(/<link\b[^>]*\bhref\s*=\s*['"]([^'"]+)['"][^>]*>/gi)) {
    try {
      const parsedUrl = new URL(match[1], gamePageUrl);
      const fileName = posix.basename(parsedUrl.pathname);
      if (/^toastify(?:@[\w.-]+)?\.css$/i.test(fileName)) {
        resolved.toastifyStyles = parsedUrl.href;
        sources.toastifyStyles = 'html';
      }
    } catch {
      // Некорректный атрибут href пропускаем, сохраняя fallback-адрес.
    }
  }

  return { urls: resolved, sources };
}

function findPrimaryWorktreeRefsDir(rootDir) {
  try {
    const rawCommonGitDir = execSync('git rev-parse --git-common-dir', {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!rawCommonGitDir) return null;
    const commonGitDir = resolve(rootDir, rawCommonGitDir);
    const primaryRoot = dirname(commonGitDir);
    if (resolve(primaryRoot) === resolve(rootDir)) return null;
    const candidate = join(primaryRoot, 'refs');
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

async function importSnapshotsFromPrimaryWorktree(primaryRefsDir, targetRefsDir, logger) {
  if (!primaryRefsDir || resolve(primaryRefsDir) === resolve(targetRefsDir)) return [];
  const imported = [];
  try {
    if (!existsSync(primaryRefsDir)) return imported;
    const entries = readdirSync(primaryRefsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('game_')) continue;
      const targetSnapshotDir = join(targetRefsDir, entry.name);
      if (existsSync(targetSnapshotDir)) continue;
      await copyRecursive(join(primaryRefsDir, entry.name), targetSnapshotDir);
      imported.push(entry.name);
      logger.log(`  OK: Imported ${entry.name}/ from primary worktree`);
    }
  } catch {
    // В изолированной песочнице основной worktree может быть недоступен на чтение.
  }
  return imported;
}

async function copyVendorsIntoGameDir(refsDir, gameDir) {
  for (const vendorDirName of ['ol', 'toastify', 'i18next']) {
    const vendorSource = join(refsDir, vendorDirName);
    const vendorTarget = join(gameDir, 'vendors', vendorDirName);
    if (existsSync(vendorSource)) {
      await rm(vendorTarget, { recursive: true, force: true });
      await copyRecursive(vendorSource, vendorTarget);
    }
  }
}

function extractLoadingScreenVersionFromDom(domText) {
  const match = domText.match(/loading-screen__version[^>]*>\s*Stock\/(\d+(?:\.\d+)+)/);
  return match ? match[1] : null;
}

function normalizeStubComparisonText(text) {
  // Ранние версии refs:fetch создавали инструкции-заглушки со стрелкой U+2192 вместо "->".
  return normalizeLineEndings(text).replaceAll(String.fromCharCode(0x2192), '->').trim();
}

function evaluateManualDump({
  relativePath,
  filePath,
  stubContent,
  previousManifest,
  previousVersion,
  currentVersion,
}) {
  const rawContent = readTextIfExists(filePath);
  if (rawContent === null) {
    return { isStub: true, sha256: null, capturedForVersion: null, stale: false };
  }
  const normalized = normalizeLineEndings(rawContent);
  const sha256 = sha256Text(normalized);
  const isStub =
    normalizeStubComparisonText(normalized) === normalizeStubComparisonText(stubContent);
  if (isStub) {
    return { isStub: true, sha256, capturedForVersion: null, stale: false };
  }

  const explicitVersion =
    relativePath === 'dom/body.html' ? extractLoadingScreenVersionFromDom(normalized) : null;
  const previousDump = previousManifest?.manualDumps?.[relativePath];

  let capturedForVersion = explicitVersion;
  if (!capturedForVersion) {
    if (previousDump && previousDump.sha256 === sha256) {
      capturedForVersion = previousDump.capturedForVersion ?? previousVersion ?? null;
    } else if (previousVersion && currentVersion && previousVersion !== currentVersion) {
      // Ручной файл лежал в refs/game/ еще до скачивания новой версии игры.
      capturedForVersion = previousVersion;
    } else {
      capturedForVersion = currentVersion ?? previousVersion ?? null;
    }
  }

  const stale = currentVersion !== null && capturedForVersion !== currentVersion;
  return { isStub: false, sha256, capturedForVersion, stale };
}

async function buildAssetHashes(baseDir, urlByRelativePath) {
  const entries = {};
  for (const [relativePath, sourceUrl] of Object.entries(urlByRelativePath)) {
    const fullPath = join(baseDir, relativePath);
    if (!existsSync(fullPath)) continue;
    entries[relativePath] = {
      url: sourceUrl,
      sha256: await sha256File(fullPath),
    };
  }
  return entries;
}

function listGameSnapshotNames(refsDir) {
  if (!existsSync(refsDir)) return [];
  return readdirSync(refsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('game_'))
    .map((entry) => entry.name)
    .sort();
}

function generateScoutReadme() {
  return `# SBG Scout

Android-приложение, которое оборачивает [sbg-game.ru/app](https://sbg-game.ru/app) в нативный WebView и включает встроенный менеджер юзерскриптов. Vanilla+ устанавливается и обновляется через Scout автоматически.

- Репозиторий: https://github.com/wrager/sbg-scout
- Релизы: https://github.com/wrager/sbg-scout/releases

Эта папка — **только справочник**. Источники/релизы Scout сюда автоматически не выкачиваются: Scout — нативное Android-приложение (Kotlin/Java), взаимодействие юзерскрипта с ним исчерпывается UA-детектом и поведением WebView, а не чтением его исходников.

## Детект

Scout добавляет в \`navigator.userAgent\` суффикс \`SbgScout/<version>\`. Канонический детект — функция \`isSbgScout()\` из \`src/core/host.ts\`. Напрямую матчить \`navigator.userAgent\` в модулях запрещено — всегда через \`host.ts\`.

\`\`\`ts
import { isSbgScout } from '../../core/host';

if (isSbgScout()) {
  // Код, специфичный для Scout
}
\`\`\`

## Особенности окружения

- **WebView, а не браузер.** Нет полноценной адресной строки, часть UX (bookmarks, share) перенесена в нативные меню Scout. Tampermonkey/Violentmonkey не используются — менеджер скриптов встроен в сам Scout.
- **Нативное управление экраном.** Scout сам определяет, когда экран должен оставаться включённым (геолокационная игра), поэтому Wake Lock API изнутри WebView в лучшем случае дублирует поведение хоста, а в худшем конфликтует с ним. См. ниже «Несовместимые модули».
- **Собственная строка в игровом меню настроек.** Игра рендерит внутри \`.settings-content\` отдельный \`.settings-section__item\` с текстом «SBG Scout», ведущий в нативный экран Scout. Vanilla+ использует эту строку как якорь для вставки своего пункта настроек (см. [src/core/settings/ui.ts](../../src/core/settings/ui.ts)): в Scout пункт SVP встаёт после неё, а в обычном браузере — в начале списка.
- **Установка/обновление юзерскриптов.** Scout сам скачивает релизы \`sbg-vanilla-plus.user.js\` с GitHub и ставит их в WebView — шаг «поставить Tampermonkey» для пользователя Scout отсутствует, и в README инструкция по установке в Scout отличается от инструкции для обычного браузера.

## Модули, несовместимые со Scout

Список централизован в [src/core/host.ts](../../src/core/host.ts) (\`DISALLOWED_IN_SCOUT\`). Для таких модулей \`bootstrap()\` принудительно выставляет \`false\` в \`svp_settings.modules[id]\`, а settings-UI рендерит чекбокс как \`disabled + unchecked\`.

| Модуль         | Причина несовместимости                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| \`keepScreenOn\` | Scout нативно управляет экраном. Wake Lock API из WebView дублирует/конфликтует с хостом, модуль там вреден. |

Если появляется новый несовместимый модуль — добавлять id в \`DISALLOWED_IN_SCOUT\` в \`host.ts\` и строку в таблицу выше.
`;
}

function generateReadme(manifestEntries, snapshots, currentVersion) {
  const timestamp = new Date().toISOString();
  const rows = manifestEntries
    .map((entry) => {
      const status = entry.status === 'ok' ? 'OK' : `FAIL: ${entry.error}`;
      return `| ${entry.name} | \`${entry.location}\` | ${status} |`;
    })
    .join('\n');
  const snapshotLines =
    snapshots.length > 0
      ? snapshots.map((name) => `- \`${name}/\``).join('\n')
      : '- No archived snapshots yet';

  return `# Reference Scripts

Auto-generated by \`npm run refs:fetch\`. Do not edit manually.

Last fetched: ${timestamp}
Current game version: ${currentVersion ?? 'unknown'}

## Contents

| Reference | Location | Status |
|-----------|----------|--------|
${rows}

## Versioned game snapshots

Each complete fetch saves \`game_<version>/\` automatically (with \`manifest.json\` and \`vendors/\` matching \`game/\`) and preserves previous versions across updates:

${snapshotLines}

## Automatic content

Everything except \`game/dom/\`, \`game/css/\`, \`screenshots/\` and \`scout/\` is downloaded or archived automatically.
Re-run \`npm run refs:fetch\` to update (previous \`game_<version>/\` snapshots and manual content are preserved).

## Manual content

Stub files with instructions are created automatically on first run.
Open the stub file for details on how to populate it.

- \`game/dom/body.html\` - rendered DOM (from DevTools)
- \`game/css/variables.css\` - :root CSS custom properties (from DevTools)
- \`screenshots/\` - UI screenshots
- \`scout/\` - SBG Scout reference (Android host app)
`;
}

export async function fetchRefs(options = {}) {
  const refsDir = options.refsDir ?? REFS;
  const tempDir = join(refsDir, '.tmp');
  const urls = { ...DEFAULT_URLS, ...options.urls };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const logger = options.logger ?? console;
  const prettifyFile =
    options.prettifyFile ?? ((filePath, parser) => prettify(filePath, parser, logger));
  const beautifyFile = options.beautifyFile ?? ((filePath) => beautify(filePath, logger));
  const extractZip =
    options.extractZip ??
    ((zipUrl, destinationDir, subdir, files) =>
      downloadAndExtractZip(fetchImpl, tempDir, zipUrl, destinationDir, subdir, files));
  const primaryRefsDir =
    options.primaryRefsDir !== undefined
      ? options.primaryRefsDir
      : findPrimaryWorktreeRefsDir(ROOT);

  const manifest = [];
  const warnings = [];

  function ok(name, location, source) {
    manifest.push({ name, location, source, status: 'ok' });
    logger.log(`  OK: ${name}`);
  }

  function fail(name, source, error) {
    manifest.push({ name, location: '', source, status: 'error', error });
    logger.error(`  FAIL: ${name} - ${error}`);
  }

  logger.log('Fetching references...\n');

  await importSnapshotsFromPrimaryWorktree(primaryRefsDir, refsDir, logger);

  const previousIndexHtml = readTextIfExists(join(refsDir, 'game', 'index.html'));
  const previousManifest = readJsonIfExists(join(refsDir, 'game', 'manifest.json'));
  const previousVersion =
    (previousIndexHtml ? extractGameVersion(previousIndexHtml) : null) ??
    previousManifest?.version ??
    null;

  // Сервер игры отдает только текущий релиз, поэтому прошлую версию нельзя восстановить после очистки refs/game/.
  if (
    previousVersion &&
    SAFE_VERSION_PATTERN.test(previousVersion) &&
    previousIndexHtml !== null &&
    !existsSync(join(refsDir, `game_${previousVersion}`))
  ) {
    const archivedDir = join(refsDir, `game_${previousVersion}`);
    await copyRecursive(join(refsDir, 'game'), archivedDir);
    if (!existsSync(join(archivedDir, 'vendors'))) {
      await copyVendorsIntoGameDir(refsDir, archivedDir);
    }
    logger.log(`  OK: Archived previous game snapshot (game_${previousVersion}/)`);
  }

  const preservedDirs = [
    { key: 'game-dom', path: join(refsDir, 'game', 'dom') },
    { key: 'game-css', path: join(refsDir, 'game', 'css') },
    { key: 'screenshots', path: join(refsDir, 'screenshots') },
    { key: 'scout', path: join(refsDir, 'scout') },
    ...listGameSnapshotNames(refsDir).map((snapshotName) => ({
      key: `snapshot-${snapshotName}`,
      path: join(refsDir, snapshotName),
    })),
  ];

  const preservedBackups = [];
  for (const entry of preservedDirs) {
    if (existsSync(entry.path)) {
      const backupPath = join(tempDir, 'preserved', entry.key);
      await mkdir(dirname(backupPath), { recursive: true });
      await copyRecursive(entry.path, backupPath);
      preservedBackups.push({ original: entry.path, temp: backupPath });
    }
  }

  if (existsSync(refsDir)) {
    for (const entry of readdirSync(refsDir)) {
      if (entry === '.tmp') continue;
      await rm(join(refsDir, entry), { recursive: true, force: true });
    }
  }

  const baseDirs = [
    join(refsDir, 'eui'),
    join(refsDir, 'cui'),
    join(refsDir, 'ol'),
    join(refsDir, 'toastify'),
    join(refsDir, 'i18next'),
    join(refsDir, 'game', 'dom'),
    join(refsDir, 'game', 'css'),
    join(refsDir, 'game', 'i18n'),
    join(refsDir, 'releases'),
    join(refsDir, 'screenshots'),
    join(refsDir, 'scout'),
  ];
  for (const directory of baseDirs) {
    await mkdir(directory, { recursive: true });
  }

  for (const { original, temp } of preservedBackups) {
    await rm(original, { recursive: true, force: true });
    await copyRecursive(temp, original);
  }

  const stubs = [
    { path: join(refsDir, 'game', 'dom', 'body.html'), content: BODY_HTML_STUB },
    { path: join(refsDir, 'game', 'css', 'variables.css'), content: VARIABLES_CSS_STUB },
    { path: join(refsDir, 'scout', 'README.md'), content: generateScoutReadme() },
  ];
  for (const stub of stubs) {
    if (!existsSync(stub.path)) {
      await writeFile(stub.path, stub.content, 'utf8');
    }
  }

  /*
   * Сначала получаем HTML страницы игры, чтобы динамически извлечь из него
   * актуальную версию и реальные URL внешних пакетов (ol, toastify, i18next).
   */
  let gameHtml = null;
  let currentVersion = null;
  let vendorInfo = {
    urls: {
      olBundle: urls.olBundle,
      toastifyBundle: urls.toastifyBundle,
      toastifyStyles: urls.toastifyStyles,
      i18nextBundle: urls.i18nextBundle,
    },
    sources: {
      olBundle: 'fallback',
      toastifyBundle: 'fallback',
      toastifyStyles: 'fallback',
      i18nextBundle: 'fallback',
    },
  };

  try {
    const response = await fetchUrlWith(fetchImpl, urls.gamePage);
    gameHtml = await response.text();
    currentVersion = extractGameVersion(gameHtml);
    vendorInfo = extractVendorUrls(gameHtml, urls.gamePage, urls);
    const htmlDest = join(refsDir, 'game', 'index.html');
    await writeFile(htmlDest, gameHtml, 'utf8');
    prettifyFile(htmlDest, 'html');
    ok('Game HTML', 'game/index.html', urls.gamePage);
  } catch (error) {
    fail('Game HTML', urls.gamePage, error.message);
  }

  const gameAssetUrls = {};
  if (gameHtml !== null) {
    gameAssetUrls['index.html'] = urls.gamePage;
  }
  let gameAndVendorsComplete = gameHtml !== null && currentVersion !== null;

  async function fetchEuiSources() {
    await extractZip(urls.euiZipball, join(refsDir, 'eui'), 'src', null);
    ok('EUI sources', 'eui/src/', urls.euiZipball);
  }

  async function fetchCuiSources() {
    const destination = join(refsDir, 'cui', 'index.js');
    await downloadFileWith(fetchImpl, urls.cuiSource, destination);
    prettifyFile(destination, 'babel');
    ok('CUI source', 'cui/index.js', urls.cuiSource);
  }

  async function fetchEuiRelease() {
    const destination = join(refsDir, 'releases', 'eui.user.js');
    await downloadFileWith(fetchImpl, urls.euiRelease, destination);
    beautifyFile(destination);
    ok('EUI release', 'releases/eui.user.js', urls.euiRelease);
  }

  async function fetchCuiRelease() {
    const destination = join(refsDir, 'releases', 'cui.user.js');
    await downloadFileWith(fetchImpl, urls.cuiRelease, destination);
    beautifyFile(destination);
    ok('CUI release', 'releases/cui.user.js', urls.cuiRelease);
  }

  async function fetchOlBundle() {
    const destination = join(refsDir, 'ol', 'ol.js');
    await downloadFileWith(fetchImpl, vendorInfo.urls.olBundle, destination);
    beautifyFile(destination);
    const bundleLabel = posix.basename(new URL(vendorInfo.urls.olBundle).pathname);
    ok(`OpenLayers (${bundleLabel})`, 'ol/ol.js', vendorInfo.urls.olBundle);
  }

  async function fetchToastify() {
    const scriptDest = join(refsDir, 'toastify', 'toastify.js');
    await downloadFileWith(fetchImpl, vendorInfo.urls.toastifyBundle, scriptDest);
    beautifyFile(scriptDest);
    ok('Toastify script', 'toastify/toastify.js', vendorInfo.urls.toastifyBundle);

    const stylesDest = join(refsDir, 'toastify', 'toastify.css');
    await downloadFileWith(fetchImpl, vendorInfo.urls.toastifyStyles, stylesDest);
    prettifyFile(stylesDest, 'css');
    ok('Toastify styles', 'toastify/toastify.css', vendorInfo.urls.toastifyStyles);
  }

  async function fetchI18next() {
    const destination = join(refsDir, 'i18next', 'i18next.js');
    await downloadFileWith(fetchImpl, vendorInfo.urls.i18nextBundle, destination);
    beautifyFile(destination);
    ok('i18next', 'i18next/i18next.js', vendorInfo.urls.i18nextBundle);
  }

  async function fetchRemainingGameAssets(html) {
    const scriptRelativeUrl = extractGameScriptUrl(html);
    if (scriptRelativeUrl) {
      const scriptUrl = new URL(scriptRelativeUrl, urls.gamePage).href;
      const scriptDest = join(refsDir, 'game', 'script.js');
      try {
        await downloadFileWith(fetchImpl, scriptUrl, scriptDest);
        prettifyFile(scriptDest, 'babel');
        gameAssetUrls['script.js'] = scriptUrl;
        ok('Game script', 'game/script.js', scriptUrl);
      } catch (error) {
        gameAndVendorsComplete = false;
        fail('Game script', scriptUrl, error.message);
      }
    } else {
      gameAndVendorsComplete = false;
      fail(
        'Game script',
        urls.gamePage,
        `Could not extract script URL from HTML. Preview:\n${html.substring(0, 500)}`,
      );
    }

    const stylesRelativeUrl = extractGameStylesUrl(html);
    if (stylesRelativeUrl) {
      const stylesUrl = new URL(stylesRelativeUrl, urls.gamePage).href;
      const stylesDest = join(refsDir, 'game', 'style.css');
      try {
        await downloadFileWith(fetchImpl, stylesUrl, stylesDest);
        prettifyFile(stylesDest, 'css');
        gameAssetUrls['style.css'] = stylesUrl;
        ok('Game styles', 'game/style.css', stylesUrl);
      } catch (error) {
        gameAndVendorsComplete = false;
        fail('Game styles', stylesUrl, error.message);
      }
    } else {
      gameAndVendorsComplete = false;
      fail('Game styles', urls.gamePage, 'Could not extract stylesheet URL from HTML');
    }

    try {
      const metaResponse = await fetchUrlWith(fetchImpl, urls.i18nMeta);
      const meta = await metaResponse.json();
      const languages = meta.supported;
      if (!Array.isArray(languages) || languages.length === 0) {
        throw new Error(`No supported languages in ${urls.i18nMeta}`);
      }
      const revision = extractI18nRevision(html);
      const query = revision === null ? '' : `?rev=${revision}`;
      for (const language of languages) {
        const languageUrl = new URL(`i18n/${language}.json${query}`, urls.gamePage).href;
        const relativePath = `i18n/${language}.json`;
        const destination = join(refsDir, 'game', relativePath);
        await downloadFileWith(fetchImpl, languageUrl, destination);
        prettifyFile(destination, 'json');
        gameAssetUrls[relativePath] = languageUrl;
        ok(`Game translations (${language})`, `game/${relativePath}`, languageUrl);
      }
    } catch (error) {
      gameAndVendorsComplete = false;
      fail('Game translations', urls.i18nMeta, error.message);
    }
  }

  const tasks = [
    fetchEuiSources().catch((error) => fail('EUI sources', urls.euiZipball, error.message)),
    fetchCuiSources().catch((error) => fail('CUI sources', urls.cuiSource, error.message)),
    fetchEuiRelease().catch((error) => fail('EUI release', urls.euiRelease, error.message)),
    fetchCuiRelease().catch((error) => fail('CUI release', urls.cuiRelease, error.message)),
    fetchOlBundle().catch((error) => {
      gameAndVendorsComplete = false;
      fail('OL bundle', vendorInfo.urls.olBundle, error.message);
    }),
    fetchToastify().catch((error) => {
      gameAndVendorsComplete = false;
      fail('Toastify', vendorInfo.urls.toastifyBundle, error.message);
    }),
    fetchI18next().catch((error) => {
      gameAndVendorsComplete = false;
      fail('i18next', vendorInfo.urls.i18nextBundle, error.message);
    }),
  ];
  if (gameHtml !== null) {
    tasks.push(fetchRemainingGameAssets(gameHtml));
  }
  await Promise.allSettled(tasks);

  let gameManifest = null;
  if (gameHtml !== null) {
    /*
     * Копируем внешние пакеты внутрь refs/game/vendors/, чтобы дерево refs/game/
     * совпадало с refs/game_<version>/ и git diff --no-index сравнивал их без шума.
     */
    await copyVendorsIntoGameDir(refsDir, join(refsDir, 'game'));

    const manualDumps = {
      'dom/body.html': evaluateManualDump({
        relativePath: 'dom/body.html',
        filePath: join(refsDir, 'game', 'dom', 'body.html'),
        stubContent: BODY_HTML_STUB,
        previousManifest,
        previousVersion,
        currentVersion,
      }),
      'css/variables.css': evaluateManualDump({
        relativePath: 'css/variables.css',
        filePath: join(refsDir, 'game', 'css', 'variables.css'),
        stubContent: VARIABLES_CSS_STUB,
        previousManifest,
        previousVersion,
        currentVersion,
      }),
    };

    for (const [relativePath, dumpInfo] of Object.entries(manualDumps)) {
      if (dumpInfo.stale) {
        const message = `Manual dump game/${relativePath} was captured for SBG ${dumpInfo.capturedForVersion ?? 'unknown'} (current: ${currentVersion}).`;
        warnings.push(message);
        logger.warn(`  Warning: ${message}`);
      }
    }

    const vendorUrlMap = {
      'vendors/ol/ol.js': vendorInfo.urls.olBundle,
      'vendors/toastify/toastify.js': vendorInfo.urls.toastifyBundle,
      'vendors/toastify/toastify.css': vendorInfo.urls.toastifyStyles,
      'vendors/i18next/i18next.js': vendorInfo.urls.i18nextBundle,
    };

    gameManifest = {
      schemaVersion: 1,
      version: currentVersion,
      previousVersion,
      i18nRevision: extractI18nRevision(gameHtml),
      assets: await buildAssetHashes(join(refsDir, 'game'), gameAssetUrls),
      vendors: await buildAssetHashes(join(refsDir, 'game'), vendorUrlMap),
      vendorSources: vendorInfo.sources,
      manualDumps,
    };

    await writeFile(
      join(refsDir, 'game', 'manifest.json'),
      `${JSON.stringify(gameManifest, null, 2)}\n`,
      'utf8',
    );

    if (
      gameAndVendorsComplete &&
      currentVersion !== null &&
      SAFE_VERSION_PATTERN.test(currentVersion)
    ) {
      const snapshotDir = join(refsDir, `game_${currentVersion}`);
      await rm(snapshotDir, { recursive: true, force: true });
      await copyRecursive(join(refsDir, 'game'), snapshotDir);
      ok(`Game snapshot (${currentVersion})`, `game_${currentVersion}/`, urls.gamePage);
    }
  }

  const snapshots = listGameSnapshotNames(refsDir);
  const readme = generateReadme(manifest, snapshots, currentVersion);
  await writeFile(join(refsDir, 'README.md'), readme, 'utf8');
  logger.log('  OK: README.md');

  await rm(tempDir, { recursive: true, force: true });

  const succeeded = manifest.filter((entry) => entry.status === 'ok').length;
  const failed = manifest.filter((entry) => entry.status === 'error').length;
  logger.log(`\nDone: ${succeeded} OK, ${failed} failed`);
  logger.log(`Output: ${refsDir}`);

  return {
    manifest,
    gameManifest,
    currentVersion,
    previousVersion,
    snapshots,
    warnings,
    failedCount: failed,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await fetchRefs();
  if (result.failedCount > 0) process.exitCode = 1;
}
