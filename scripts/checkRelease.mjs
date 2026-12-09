import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertReleasePr } from './releaseNotes.mjs';

function checkReleaseVersions(directory) {
  const read = (file) => readFileSync(resolve(directory, file), 'utf8');
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version, 'Lockfile version must match package.version');
  assert.equal(
    lock.packages[''].version,
    version,
    'Lockfile root version must match package.version',
  );
  assert.equal(
    JSON.parse(read('.release-please-manifest.json'))['.'],
    version,
    'Release Please manifest must match package.version',
  );
  return version;
}

function isReleasePullRequest(environment) {
  if (environment.GITHUB_EVENT_NAME !== 'pull_request') return false;
  const { pull_request: pull } = JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH, 'utf8'));
  if (!pull?.head?.repo || !environment.GITHUB_REPOSITORY) return false;
  try {
    assertReleasePr(pull, environment.GITHUB_REPOSITORY);
    return true;
  } catch (error) {
    if (error.code === 'ERR_ASSERTION') return false;
    throw error;
  }
}

export function checkRelease(directory, tag, assetDirectory) {
  const read = (file) => readFileSync(resolve(directory, file), 'utf8');
  const version = checkReleaseVersions(directory);
  const expectedTag = tag ?? `v${version}`;
  assert.equal(expectedTag, `v${version}`, 'Release tag must match package.version');
  assert.equal(
    read('RELEASE_NOTES.md').split(/\r?\n/, 1)[0],
    `# ${expectedTag}`,
    'RELEASE_NOTES.md must start with the release version',
  );

  if (assetDirectory) {
    const sources = ['sbg-vanilla-plus.user.js', 'sbg-vanilla-plus.meta.js'].map((name) =>
      readFileSync(resolve(directory, assetDirectory, name), 'utf8'),
    );
    const headers = sources.map((source) => {
      assert.ok(source.startsWith('// ==UserScript=='), 'Missing userscript metadata');
      const end = source.indexOf('// ==/UserScript==');
      assert.ok(end > 0, 'Incomplete userscript metadata');
      const header = source.slice(0, end);
      assert.equal(
        header.match(/^\/\/ @version\s+(\S+)$/m)?.[1],
        version,
        'Asset version must match the release tag',
      );
      return header;
    });
    assert.equal(headers[0], headers[1], 'Release assets must have identical metadata');
    assert.ok(
      sources[0]
        .slice(sources[0].indexOf('// ==/UserScript==') + '// ==/UserScript=='.length)
        .trim(),
      'Userscript must contain executable code',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [tag, assetDirectory] = process.argv.slice(2);
  if (tag === '--ci' && isReleasePullRequest(process.env)) {
    checkReleaseVersions(process.cwd());
    console.log('Release versions are consistent. Prepare release checks the generated notes.');
  } else {
    checkRelease(process.cwd(), tag === '--ci' ? undefined : tag, assetDirectory);
    console.log('Release version, notes and requested assets are consistent.');
  }
}
