import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
  ' * Static :root and dark-theme variables are already downloaded into refs/game/<version>/style.css.',
  ' * Capture this file only when inspecting runtime-computed CSS variables from DevTools:',
  ' * 1. Open https://sbg-game.ru/app/ in browser',
  ' * 2. Open DevTools -> Console',
  " * 3. Run: console.log([...document.styleSheets].flatMap(s => { try { return [...s.cssRules] } catch { return [] } }).filter(r => r.selectorText?.startsWith(':root')).map(r => r.cssText).join('\\n'))",
  ' * 4. Replace this file contents with the result',
  ' */',
  '',
].join('\n');

const LEGACY_VARIABLES_CSS_STUB = [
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
const SNAPSHOT_CONTENT_ENTRIES = [
  'index.html',
  'script.js',
  'style.css',
  'i18n',
  'vendors',
  'manifest.json',
];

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

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readTextIfExists(filePath) {
  try {
    if (!isRegularFile(filePath)) return null;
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

function compareSemver(left, right) {
  const leftParts = left.split('.').map((part) => Number.parseInt(part, 10));
  const rightParts = right.split('.').map((part) => Number.parseInt(part, 10));
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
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
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const zipPath = join(tempDir, `archive-${token}.zip`);

  await downloadFileWith(fetchImpl, zipUrl, zipPath);
  await mkdir(destinationDir, { recursive: true });

  const extractDir = join(tempDir, `extract-${token}`);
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

async function copyRecursive(source, destination, copyFileImpl = copyFile) {
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyRecursive(sourcePath, destinationPath, copyFileImpl);
    } else {
      await copyFileImpl(sourcePath, destinationPath);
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
 * Извлекает фактические адреса OpenLayers, Toastify и i18next из HTML страницы игры.
 * Если тег библиотеки отсутствует или переименован, возвращает null вместо старого URL.
 */
export function extractVendorUrls(html, gamePageUrl = DEFAULT_URLS.gamePage) {
  const resolved = {
    olBundle: null,
    toastifyBundle: null,
    toastifyStyles: null,
    i18nextBundle: null,
  };
  const sources = {
    olBundle: 'missing',
    toastifyBundle: 'missing',
    toastifyStyles: 'missing',
    i18nextBundle: 'missing',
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
      // Некорректный атрибут src оставляет библиотеку неподтвержденной ('missing').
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
      // Некорректный атрибут href оставляет таблицу стилей неподтвержденной ('missing').
    }
  }

  return { urls: resolved, sources };
}

/**
 * Проверяет полноту каталога снимка игры (поддерживая старые снимки без manifest.json).
 */
export function isCompleteGameSnapshotDir(snapshotDir, expectedVersion = null) {
  try {
    const html = readTextIfExists(join(snapshotDir, 'index.html'));
    if (html === null) return false;
    const detectedVersion = extractGameVersion(html);
    if (!detectedVersion || !SAFE_VERSION_PATTERN.test(detectedVersion)) return false;
    if (expectedVersion !== null && detectedVersion !== expectedVersion) return false;
    if (!isRegularFile(join(snapshotDir, 'script.js'))) return false;
    if (!isRegularFile(join(snapshotDir, 'style.css'))) return false;

    const i18nDir = join(snapshotDir, 'i18n');
    if (!existsSync(i18nDir)) return false;
    const i18nFiles = readdirSync(i18nDir, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.endsWith('.json'),
    );
    if (i18nFiles.length === 0) return false;

    const manifestPath = join(snapshotDir, 'manifest.json');
    if (existsSync(manifestPath)) {
      const parsedManifest = readJsonIfExists(manifestPath);
      if (!parsedManifest || parsedManifest.version !== detectedVersion) return false;
      if (parsedManifest.assets && typeof parsedManifest.assets === 'object') {
        for (const relativeAsset of Object.keys(parsedManifest.assets)) {
          if (!isRegularFile(join(snapshotDir, relativeAsset))) return false;
        }
      }
    }

    return true;
  } catch {
    return false;
  }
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

async function copyVendorsIntoSnapshotDir(vendorBaseDir, snapshotDir, copyFileImpl = copyFile) {
  for (const vendorDirName of ['ol', 'toastify', 'i18next']) {
    const vendorSource = join(vendorBaseDir, vendorDirName);
    const vendorTarget = join(snapshotDir, 'vendors', vendorDirName);
    if (existsSync(vendorSource)) {
      await rm(vendorTarget, { recursive: true, force: true });
      await copyRecursive(vendorSource, vendorTarget, copyFileImpl);
    }
  }
}

function normalizeStubComparisonText(text) {
  // Ранние версии refs:fetch создавали инструкции-заглушки со стрелкой U+2192 вместо "->".
  return normalizeLineEndings(text).replaceAll(String.fromCharCode(0x2192), '->').trim();
}

function isStubText(rawText, stubContent, legacyStubs = []) {
  const normalized = normalizeStubComparisonText(rawText);
  if (normalized === normalizeStubComparisonText(stubContent)) return true;
  return legacyStubs.some((legacy) => normalized === normalizeStubComparisonText(legacy));
}

async function rescueManualDumpsFromLegacyDir(legacyGameDir, targetGameRoot) {
  const candidates = [
    { relativePath: join('dom', 'body.html'), stub: BODY_HTML_STUB, legacyStubs: [] },
    {
      relativePath: join('css', 'variables.css'),
      stub: VARIABLES_CSS_STUB,
      legacyStubs: [LEGACY_VARIABLES_CSS_STUB],
    },
  ];
  for (const { relativePath, stub, legacyStubs } of candidates) {
    const sourceFile = join(legacyGameDir, relativePath);
    const sourceText = readTextIfExists(sourceFile);
    if (sourceText === null || isStubText(sourceText, stub, legacyStubs)) continue;

    const targetFile = join(targetGameRoot, relativePath);
    const targetText = readTextIfExists(targetFile);
    if (targetText === null || isStubText(targetText, stub, legacyStubs)) {
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, sourceText, 'utf8');
    }
  }
}

async function copySnapshotEntries(
  sourceDir,
  destinationDir,
  fallbackVendorRoot = null,
  copyFileImpl = copyFile,
) {
  await mkdir(destinationDir, { recursive: true });
  for (const entryName of SNAPSHOT_CONTENT_ENTRIES) {
    const sourcePath = join(sourceDir, entryName);
    if (!existsSync(sourcePath)) continue;
    const destinationPath = join(destinationDir, entryName);
    if (statSync(sourcePath).isDirectory()) {
      await copyRecursive(sourcePath, destinationPath, copyFileImpl);
    } else {
      await copyFileImpl(sourcePath, destinationPath);
    }
  }
  if (fallbackVendorRoot && !existsSync(join(destinationDir, 'vendors'))) {
    await copyVendorsIntoSnapshotDir(fallbackVendorRoot, destinationDir, copyFileImpl);
  }
}

async function stageAndInstallSnapshot({
  sourceDir,
  version,
  targetRefsDir,
  tempDir,
  fallbackVendorRoot = null,
  copyFileImpl = copyFile,
}) {
  if (!SAFE_VERSION_PATTERN.test(version)) return false;
  if (!isCompleteGameSnapshotDir(sourceDir, version)) return false;

  const targetSnapshotDir = join(targetRefsDir, 'game', version);
  if (isCompleteGameSnapshotDir(targetSnapshotDir, version)) return false;

  const stageDir = join(
    tempDir,
    'snapshot-import',
    `${version}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await copySnapshotEntries(sourceDir, stageDir, fallbackVendorRoot, copyFileImpl);
    if (!isCompleteGameSnapshotDir(stageDir, version)) {
      await rm(stageDir, { recursive: true, force: true });
      return false;
    }
    await rm(targetSnapshotDir, { recursive: true, force: true });
    await copyRecursive(stageDir, targetSnapshotDir, copyFileImpl);
    await rm(stageDir, { recursive: true, force: true });
    return true;
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true });
    throw error;
  }
}

async function migrateLegacyLocalLayouts(refsDir, tempDir, logger) {
  const gameRoot = join(refsDir, 'game');

  // 1. Старый плоский снимок прямо в refs/game/ (до перехода на refs/game/<version>/).
  const flatHtml = readTextIfExists(join(gameRoot, 'index.html'));
  const flatVersion = flatHtml ? extractGameVersion(flatHtml) : null;
  if (flatVersion && isCompleteGameSnapshotDir(gameRoot, flatVersion)) {
    try {
      const migrated = await stageAndInstallSnapshot({
        sourceDir: gameRoot,
        version: flatVersion,
        targetRefsDir: refsDir,
        tempDir,
        fallbackVendorRoot: refsDir,
      });
      if (migrated) {
        logger.log(`  OK: Migrated legacy game/ snapshot to game/${flatVersion}/`);
      }
    } catch {
      // При сбое миграции плоские файлы не удаляем, чтобы не потерять исходник.
      return;
    }
  }

  for (const entryName of SNAPSHOT_CONTENT_ENTRIES) {
    const flatEntry = join(gameRoot, entryName);
    if (existsSync(flatEntry)) {
      await rm(flatEntry, { recursive: true, force: true });
    }
  }

  // 2. Прежние локальные папки refs/game_<version>/.
  if (!existsSync(refsDir)) return;
  for (const entry of readdirSync(refsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('game_')) continue;
    const version = entry.name.slice('game_'.length);
    if (!SAFE_VERSION_PATTERN.test(version)) continue;
    const legacyDir = join(refsDir, entry.name);
    try {
      await rescueManualDumpsFromLegacyDir(legacyDir, gameRoot);
      await stageAndInstallSnapshot({
        sourceDir: legacyDir,
        version,
        targetRefsDir: refsDir,
        tempDir,
      });
      if (isCompleteGameSnapshotDir(join(gameRoot, version), version)) {
        await rm(legacyDir, { recursive: true, force: true });
      }
    } catch {
      // Ошибка на одной локальной папке не должна прерывать миграцию остальных.
    }
  }
}

function collectSnapshotCandidates(sourceRefsDir) {
  const candidates = [];
  if (!existsSync(sourceRefsDir)) return candidates;

  const gameRoot = join(sourceRefsDir, 'game');
  if (existsSync(gameRoot)) {
    for (const entry of readdirSync(gameRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && SAFE_VERSION_PATTERN.test(entry.name)) {
        candidates.push({
          version: entry.name,
          sourceDir: join(gameRoot, entry.name),
          fallbackVendorRoot: null,
        });
      }
    }

    const flatHtml = readTextIfExists(join(gameRoot, 'index.html'));
    const flatVersion = flatHtml ? extractGameVersion(flatHtml) : null;
    if (flatVersion && SAFE_VERSION_PATTERN.test(flatVersion)) {
      candidates.push({
        version: flatVersion,
        sourceDir: gameRoot,
        fallbackVendorRoot: sourceRefsDir,
      });
    }
  }

  for (const entry of readdirSync(sourceRefsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('game_')) continue;
    const version = entry.name.slice('game_'.length);
    if (!SAFE_VERSION_PATTERN.test(version)) continue;
    candidates.push({
      version,
      sourceDir: join(sourceRefsDir, entry.name),
      fallbackVendorRoot: null,
    });
  }

  return candidates;
}

async function importSnapshotsFromPrimaryWorktree(
  primaryRefsDir,
  targetRefsDir,
  tempDir,
  logger,
  copyFileImpl = copyFile,
) {
  if (!primaryRefsDir || resolve(primaryRefsDir) === resolve(targetRefsDir)) return [];
  const imported = [];
  let candidates = [];
  try {
    candidates = collectSnapshotCandidates(primaryRefsDir);
  } catch {
    // В изолированной песочнице основной worktree может быть недоступен на чтение.
    return imported;
  }

  for (const candidate of candidates) {
    try {
      const installed = await stageAndInstallSnapshot({
        sourceDir: candidate.sourceDir,
        version: candidate.version,
        targetRefsDir,
        tempDir,
        fallbackVendorRoot: candidate.fallbackVendorRoot,
        copyFileImpl,
      });
      if (installed) {
        imported.push(candidate.version);
        logger.log(`  OK: Imported game/${candidate.version}/ from primary worktree`);
      }
    } catch {
      // Сбой чтения одного архива не должен оставлять неполную папку или срывать остальные.
    }
  }

  return imported;
}

function listCompleteGameVersions(refsDir) {
  const gameRoot = join(refsDir, 'game');
  if (!existsSync(gameRoot)) return [];
  return readdirSync(gameRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        SAFE_VERSION_PATTERN.test(entry.name) &&
        isCompleteGameSnapshotDir(join(gameRoot, entry.name), entry.name),
    )
    .map((entry) => entry.name)
    .sort(compareSemver);
}

function extractLoadingScreenVersionFromDom(domText) {
  const match = domText.match(/loading-screen__version[^>]*>\s*Stock\/(\d+(?:\.\d+)+)/);
  return match ? match[1] : null;
}

function evaluateManualDump({
  relativePath,
  filePath,
  stubContent,
  legacyStubs = [],
  baselineManifest,
  baselineVersion,
  currentVersion,
}) {
  const rawContent = readTextIfExists(filePath);
  if (rawContent === null) {
    return { isStub: true, sha256: null, capturedForVersion: null, stale: false };
  }
  const normalized = normalizeLineEndings(rawContent);
  const sha256 = sha256Text(normalized);
  if (isStubText(normalized, stubContent, legacyStubs)) {
    return { isStub: true, sha256, capturedForVersion: null, stale: false };
  }

  const explicitVersion =
    relativePath === 'dom/body.html' ? extractLoadingScreenVersionFromDom(normalized) : null;
  const previousDump = baselineManifest?.manualDumps?.[relativePath];

  let capturedForVersion = explicitVersion;
  if (!capturedForVersion) {
    if (previousDump && previousDump.sha256 === sha256) {
      capturedForVersion = previousDump.capturedForVersion ?? baselineVersion ?? null;
    } else if (baselineVersion && currentVersion && baselineVersion !== currentVersion) {
      // Ручной дамп без предыдущего манифеста лежал в refs/game/ еще до скачивания новой версии.
      capturedForVersion = baselineVersion;
    } else {
      capturedForVersion = currentVersion ?? baselineVersion ?? null;
    }
  }

  const stale = currentVersion !== null && capturedForVersion !== currentVersion;
  return { isStub: false, sha256, capturedForVersion, stale };
}

async function buildAssetHashes(baseDir, urlByRelativePath) {
  const entries = {};
  for (const [relativePath, sourceUrl] of Object.entries(urlByRelativePath)) {
    if (!sourceUrl) continue;
    const fullPath = join(baseDir, relativePath);
    if (!isRegularFile(fullPath)) continue;
    entries[relativePath] = {
      url: sourceUrl,
      sha256: await sha256File(fullPath),
    };
  }
  return entries;
}

function generateScoutReadme() {
  return `# SBG Scout

Android-приложение, которое оборачивает [sbg-game.ru/app](https://sbg-game.ru/app) в нативный WebView и включает встроенный менеджер юзерскриптов. Vanilla+ устанавливается и обновляется через Scout автоматически.

- Репозиторий: https://github.com/wrager/sbg-scout
- Релизы: https://github.com/wrager/sbg-scout/releases

Эта папка - **только справочник**. Источники/релизы Scout сюда автоматически не выкачиваются: Scout - нативное Android-приложение (Kotlin/Java), взаимодействие юзерскрипта с ним исчерпывается UA-детектом и поведением WebView, а не чтением его исходников.

## Детект

Scout добавляет в \`navigator.userAgent\` суффикс \`SbgScout/<version>\`. Канонический детект - функция \`isSbgScout()\` из \`src/core/host.ts\`. Напрямую матчить \`navigator.userAgent\` в модулях запрещено - всегда через \`host.ts\`.

\`\`\`ts
import { isSbgScout } from '../../core/host';

if (isSbgScout()) {
  // Код, специфичный для Scout
}
\`\`\`

## Особенности окружения

- **WebView, а не браузер.** Нет полноценной адресной строки, часть UX (bookmarks, share) перенесена в нативные меню Scout. Tampermonkey/Violentmonkey не используются - менеджер скриптов встроен в сам Scout.
- **Нативное управление экраном.** Scout сам определяет, когда экран должен оставаться включённым (геолокационная игра), поэтому Wake Lock API изнутри WebView в лучшем случае дублирует поведение хоста, а в худшем конфликтует с ним. См. ниже «Несовместимые модули».
- **Собственная строка в игровом меню настроек.** Игра рендерит внутри \`.settings-content\` отдельный \`.settings-section__item\` с текстом «SBG Scout», ведущий в нативный экран Scout. Vanilla+ использует эту строку как якорь для вставки своего пункта настроек (см. [src/core/settings/ui.ts](../../src/core/settings/ui.ts)): в Scout пункт SVP встаёт после неё, а в обычном браузере - в начале списка.
- **Установка/обновление юзерскриптов.** Scout сам скачивает релизы \`sbg-vanilla-plus.user.js\` с GitHub и ставит их в WebView - шаг «поставить Tampermonkey» для пользователя Scout отсутствует, и в README инструкция по установке в Scout отличается от инструкции для обычного браузера.

## Модули, несовместимые со Scout

Список централизован в [src/core/host.ts](../../src/core/host.ts) (\`DISALLOWED_IN_SCOUT\`). Для таких модулей \`bootstrap()\` принудительно выставляет \`false\` в \`svp_settings.modules[id]\`, а settings-UI рендерит чекбокс как \`disabled + unchecked\`.

| Модуль         | Причина несовместимости                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| \`keepScreenOn\` | Scout нативно управляет экраном. Wake Lock API из WebView дублирует/конфликтует с хостом, модуль там вреден. |

Если появляется новый несовместимый модуль - добавлять id в \`DISALLOWED_IN_SCOUT\` в \`host.ts\` и строку в таблицу выше.
`;
}

function generateReadme(manifestEntries, versions, activeVersion) {
  const timestamp = new Date().toISOString();
  const rows = manifestEntries
    .map((entry) => {
      const status = entry.status === 'ok' ? 'OK' : `FAIL: ${entry.error}`;
      return `| ${entry.name} | \`${entry.location}\` | ${status} |`;
    })
    .join('\n');
  const snapshotLines =
    versions.length > 0
      ? versions.map((version) => `- \`game/${version}/\``).join('\n')
      : '- No complete game snapshots yet';

  return `# Reference Scripts

Auto-generated by \`npm run refs:fetch\`. Do not edit manually.

Last fetched: ${timestamp}
Current game version: ${activeVersion ?? 'unknown'}

## Contents

| Reference | Location | Status |
|-----------|----------|--------|
${rows}

## Versioned game snapshots

Each complete fetch saves \`game/<version>/\` automatically (with \`manifest.json\` and \`vendors/\`) and preserves previous versions across updates:

${snapshotLines}

## Automatic content

Managed directories (\`eui/\`, \`cui/\`, \`releases/\`, \`ol/\`, \`toastify/\`, \`i18next/\`, \`game/<version>/\`) are updated only after a successful download.
Re-run \`npm run refs:fetch\` to update; previous \`game/<version>/\` snapshots, manual files and extra directories in \`refs/\` are preserved.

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
  const copyFileImpl = options.copyFileImpl ?? copyFile;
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

  function warn(message) {
    warnings.push(message);
    logger.warn(`  Warning: ${message}`);
  }

  function fail(name, source, error) {
    manifest.push({ name, location: '', source, status: 'error', error });
    logger.error(`  FAIL: ${name} - ${error}`);
  }

  logger.log('Fetching references...\n');

  // Сбрасываем временные файлы прерванного запуска до любых операций со снимками.
  await rm(tempDir, { recursive: true, force: true });
  await mkdir(refsDir, { recursive: true });

  await migrateLegacyLocalLayouts(refsDir, tempDir, logger);
  await importSnapshotsFromPrimaryWorktree(primaryRefsDir, refsDir, tempDir, logger, copyFileImpl);

  const manualDirs = [
    join(refsDir, 'game', 'dom'),
    join(refsDir, 'game', 'css'),
    join(refsDir, 'screenshots'),
    join(refsDir, 'scout'),
  ];
  for (const directory of manualDirs) {
    await mkdir(directory, { recursive: true });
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

  const existingVersionsBeforeFetch = listCompleteGameVersions(refsDir);
  const baselineVersion =
    existingVersionsBeforeFetch.length > 0
      ? existingVersionsBeforeFetch[existingVersionsBeforeFetch.length - 1]
      : null;
  const baselineManifest = baselineVersion
    ? readJsonIfExists(join(refsDir, 'game', baselineVersion, 'manifest.json'))
    : null;

  const stageRoot = join(tempDir, 'stage');
  const stageGameDir = join(stageRoot, 'game');
  const stageVendorsDir = join(stageRoot, 'vendors');
  const stageExternalDir = join(stageRoot, 'external');
  await mkdir(join(stageGameDir, 'i18n'), { recursive: true });

  let gameHtml = null;
  let currentVersion = null;
  let vendorInfo = {
    urls: {
      olBundle: null,
      toastifyBundle: null,
      toastifyStyles: null,
      i18nextBundle: null,
    },
    sources: {
      olBundle: 'missing',
      toastifyBundle: 'missing',
      toastifyStyles: 'missing',
      i18nextBundle: 'missing',
    },
  };

  try {
    const response = await fetchUrlWith(fetchImpl, urls.gamePage);
    gameHtml = await response.text();
    currentVersion = extractGameVersion(gameHtml);
    vendorInfo = extractVendorUrls(gameHtml, urls.gamePage);
    const htmlDest = join(stageGameDir, 'index.html');
    await writeFile(htmlDest, gameHtml, 'utf8');
    prettifyFile(htmlDest, 'html');
  } catch (error) {
    fail('Game HTML', urls.gamePage, error.message);
  }

  const gameAssetUrls = {};
  if (gameHtml !== null && currentVersion !== null && SAFE_VERSION_PATTERN.test(currentVersion)) {
    gameAssetUrls['index.html'] = urls.gamePage;
    ok('Game HTML', `game/${currentVersion}/index.html`, urls.gamePage);
  } else if (gameHtml !== null) {
    fail('Game version', urls.gamePage, 'Could not extract a valid game version from HTML');
  }

  let gameAndVendorsComplete =
    gameHtml !== null && currentVersion !== null && SAFE_VERSION_PATTERN.test(currentVersion);

  async function fetchEuiSources() {
    const stagedEui = join(stageExternalDir, 'eui');
    await extractZip(urls.euiZipball, stagedEui, 'src', null);
    const targetEui = join(refsDir, 'eui');
    await rm(targetEui, { recursive: true, force: true });
    await copyRecursive(stagedEui, targetEui);
    ok('EUI sources', 'eui/src/', urls.euiZipball);
  }

  async function fetchCuiSources() {
    const stagedFile = join(stageExternalDir, 'cui', 'index.js');
    await downloadFileWith(fetchImpl, urls.cuiSource, stagedFile);
    prettifyFile(stagedFile, 'babel');
    const destination = join(refsDir, 'cui', 'index.js');
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(stagedFile, destination);
    ok('CUI source', 'cui/index.js', urls.cuiSource);
  }

  async function fetchEuiRelease() {
    const stagedFile = join(stageExternalDir, 'releases', 'eui.user.js');
    await downloadFileWith(fetchImpl, urls.euiRelease, stagedFile);
    beautifyFile(stagedFile);
    const destination = join(refsDir, 'releases', 'eui.user.js');
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(stagedFile, destination);
    ok('EUI release', 'releases/eui.user.js', urls.euiRelease);
  }

  async function fetchCuiRelease() {
    const stagedFile = join(stageExternalDir, 'releases', 'cui.user.js');
    await downloadFileWith(fetchImpl, urls.cuiRelease, stagedFile);
    beautifyFile(stagedFile);
    const destination = join(refsDir, 'releases', 'cui.user.js');
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(stagedFile, destination);
    ok('CUI release', 'releases/cui.user.js', urls.cuiRelease);
  }

  async function fetchOlBundle() {
    if (!vendorInfo.urls.olBundle) {
      warn('Could not detect OpenLayers script URL in game HTML; skipped vendor download.');
      return;
    }
    const destination = join(stageVendorsDir, 'ol', 'ol.js');
    await downloadFileWith(fetchImpl, vendorInfo.urls.olBundle, destination);
    beautifyFile(destination);
    const bundleLabel = posix.basename(new URL(vendorInfo.urls.olBundle).pathname);
    ok(`OpenLayers (${bundleLabel})`, 'ol/ol.js', vendorInfo.urls.olBundle);
  }

  async function fetchToastify() {
    if (vendorInfo.urls.toastifyBundle) {
      const scriptDest = join(stageVendorsDir, 'toastify', 'toastify.js');
      await downloadFileWith(fetchImpl, vendorInfo.urls.toastifyBundle, scriptDest);
      beautifyFile(scriptDest);
      ok('Toastify script', 'toastify/toastify.js', vendorInfo.urls.toastifyBundle);
    } else {
      warn('Could not detect Toastify script URL in game HTML; skipped vendor download.');
    }

    if (vendorInfo.urls.toastifyStyles) {
      const stylesDest = join(stageVendorsDir, 'toastify', 'toastify.css');
      await downloadFileWith(fetchImpl, vendorInfo.urls.toastifyStyles, stylesDest);
      prettifyFile(stylesDest, 'css');
      ok('Toastify styles', 'toastify/toastify.css', vendorInfo.urls.toastifyStyles);
    } else {
      warn('Could not detect Toastify stylesheet URL in game HTML; skipped vendor download.');
    }
  }

  async function fetchI18next() {
    if (!vendorInfo.urls.i18nextBundle) {
      warn('Could not detect i18next script URL in game HTML; skipped vendor download.');
      return;
    }
    const destination = join(stageVendorsDir, 'i18next', 'i18next.js');
    await downloadFileWith(fetchImpl, vendorInfo.urls.i18nextBundle, destination);
    beautifyFile(destination);
    ok('i18next', 'i18next/i18next.js', vendorInfo.urls.i18nextBundle);
  }

  async function fetchRemainingGameAssets(html, versionLabel) {
    const scriptRelativeUrl = extractGameScriptUrl(html);
    if (scriptRelativeUrl) {
      const scriptUrl = new URL(scriptRelativeUrl, urls.gamePage).href;
      const scriptDest = join(stageGameDir, 'script.js');
      try {
        await downloadFileWith(fetchImpl, scriptUrl, scriptDest);
        prettifyFile(scriptDest, 'babel');
        gameAssetUrls['script.js'] = scriptUrl;
        ok('Game script', `game/${versionLabel}/script.js`, scriptUrl);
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
      const stylesDest = join(stageGameDir, 'style.css');
      try {
        await downloadFileWith(fetchImpl, stylesUrl, stylesDest);
        prettifyFile(stylesDest, 'css');
        gameAssetUrls['style.css'] = stylesUrl;
        ok('Game styles', `game/${versionLabel}/style.css`, stylesUrl);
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
        const destination = join(stageGameDir, relativePath);
        await downloadFileWith(fetchImpl, languageUrl, destination);
        prettifyFile(destination, 'json');
        gameAssetUrls[relativePath] = languageUrl;
        ok(`Game translations (${language})`, `game/${versionLabel}/${relativePath}`, languageUrl);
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
  ];
  if (gameAndVendorsComplete && gameHtml !== null && currentVersion !== null) {
    tasks.push(
      fetchOlBundle().catch((error) => {
        gameAndVendorsComplete = false;
        fail('OL bundle', vendorInfo.urls.olBundle ?? urls.gamePage, error.message);
      }),
      fetchToastify().catch((error) => {
        gameAndVendorsComplete = false;
        fail(
          'Toastify',
          vendorInfo.urls.toastifyBundle ?? vendorInfo.urls.toastifyStyles ?? urls.gamePage,
          error.message,
        );
      }),
      fetchI18next().catch((error) => {
        gameAndVendorsComplete = false;
        fail('i18next', vendorInfo.urls.i18nextBundle ?? urls.gamePage, error.message);
      }),
      fetchRemainingGameAssets(gameHtml, currentVersion),
    );
  }
  await Promise.allSettled(tasks);

  const priorVersions = existingVersionsBeforeFetch.filter((version) => version !== currentVersion);
  const previousVersion = priorVersions.length > 0 ? priorVersions[priorVersions.length - 1] : null;

  let gameManifest = null;
  if (gameAndVendorsComplete && gameHtml !== null && currentVersion !== null) {
    await copyVendorsIntoSnapshotDir(stageVendorsDir, stageGameDir);

    const manualDumps = {
      'dom/body.html': evaluateManualDump({
        relativePath: 'dom/body.html',
        filePath: join(refsDir, 'game', 'dom', 'body.html'),
        stubContent: BODY_HTML_STUB,
        baselineManifest,
        baselineVersion,
        currentVersion,
      }),
      'css/variables.css': evaluateManualDump({
        relativePath: 'css/variables.css',
        filePath: join(refsDir, 'game', 'css', 'variables.css'),
        stubContent: VARIABLES_CSS_STUB,
        legacyStubs: [LEGACY_VARIABLES_CSS_STUB],
        baselineManifest,
        baselineVersion,
        currentVersion,
      }),
    };

    const vendorUrlMap = {
      'vendors/ol/ol.js': vendorInfo.urls.olBundle,
      'vendors/toastify/toastify.js': vendorInfo.urls.toastifyBundle,
      'vendors/toastify/toastify.css': vendorInfo.urls.toastifyStyles,
      'vendors/i18next/i18next.js': vendorInfo.urls.i18nextBundle,
    };

    gameManifest = {
      schemaVersion: 2,
      version: currentVersion,
      previousVersion,
      i18nRevision: extractI18nRevision(gameHtml),
      assets: await buildAssetHashes(stageGameDir, gameAssetUrls),
      vendors: await buildAssetHashes(stageGameDir, vendorUrlMap),
      vendorSources: vendorInfo.sources,
      manualDumps,
    };

    await writeFile(
      join(stageGameDir, 'manifest.json'),
      `${JSON.stringify(gameManifest, null, 2)}\n`,
      'utf8',
    );

    if (isCompleteGameSnapshotDir(stageGameDir, currentVersion)) {
      for (const [relativePath, dumpInfo] of Object.entries(manualDumps)) {
        if (dumpInfo.stale) {
          warn(
            `Manual dump game/${relativePath} was captured for SBG ${dumpInfo.capturedForVersion ?? 'unknown'} (current: ${currentVersion}).`,
          );
        }
      }

      const targetSnapshotDir = join(refsDir, 'game', currentVersion);
      await rm(targetSnapshotDir, { recursive: true, force: true });
      await copyRecursive(stageGameDir, targetSnapshotDir);

      for (const vendorDirName of ['ol', 'toastify', 'i18next']) {
        const stagedVendor = join(stageVendorsDir, vendorDirName);
        const topVendor = join(refsDir, vendorDirName);
        await rm(topVendor, { recursive: true, force: true });
        if (existsSync(stagedVendor)) {
          await copyRecursive(stagedVendor, topVendor);
        }
      }

      ok(`Game snapshot (${currentVersion})`, `game/${currentVersion}/`, urls.gamePage);
    } else {
      gameManifest = null;
      fail('Game snapshot validation', urls.gamePage, 'Staged game snapshot is incomplete');
    }
  }

  const snapshots = listCompleteGameVersions(refsDir);
  const activeVersion =
    gameManifest?.version ?? (snapshots.length > 0 ? snapshots[snapshots.length - 1] : null);
  const readme = generateReadme(manifest, snapshots, activeVersion);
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
    currentVersion: gameManifest?.version ?? null,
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
