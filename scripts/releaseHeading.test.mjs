import assert from 'node:assert/strict';
import test from 'node:test';
import { main, NOTES_END, NOTES_START, ReleaseNotes } from './releaseNotes.mjs';

const repository = 'wrager/example';
const version = '1.3.0';
const heading = '## [1.3.0](https://github.com/wrager/example/compare/v1.2.0...v1.3.0)';
const dated = `${heading} (2026-12-08)`;
const title = `chore(main): release ${version}`;

function description(versionHeading, notes = 'Исправлены метки.') {
  return [
    'Release Please',
    '---',
    '',
    versionHeading,
    '',
    NOTES_START,
    '## Исправления',
    notes,
    dated,
    NOTES_END,
    '',
    '---',
    'Release Please footer',
  ].join('\r\n');
}

async function runEnsure(t, listedBody, currentBody = listedBody) {
  const reads = [];
  const writes = [];
  const listed = { number: 69, title, body: listedBody };
  t.mock.method(ReleaseNotes.prototype, 'find', async (number) => {
    reads.push(number);
    return number === undefined ? listed : { ...listed, body: currentBody };
  });
  t.mock.method(ReleaseNotes.prototype, 'request', async (path, options) => {
    writes.push({ path, ...options });
    return { ...listed, body: options.body.body };
  });
  t.mock.method(ReleaseNotes.prototype, 'ensure', async () => ({ html_url: 'draft' }));
  const status = t.mock.method(ReleaseNotes.prototype, 'status', async () => {});
  await main(['ensure'], { GITHUB_REPOSITORY: repository });
  return { reads, writes, checkedBody: status.mock.calls[0].arguments[0].body };
}

test('ensure removes only the version heading date from the current release PR body', async (t) => {
  const currentNotes = 'Уточнённый вручную текст от 2026-12-08.';
  const expected = description(heading, currentNotes);
  const { reads, writes, checkedBody } = await runEnsure(
    t,
    description(dated),
    description(dated, currentNotes),
  );
  assert.deepEqual(writes, [{ method: 'PATCH', path: '/pulls/69', body: { body: expected } }]);
  assert.deepEqual(reads, [undefined, 69]);
  assert.equal(checkedBody, expected);
});

test('ensure skips the write when the current PR heading has already been edited', async (t) => {
  const current = description(heading, 'Новый текст.');
  const { writes, checkedBody } = await runEnsure(t, description(dated), current);
  assert.deepEqual(writes, []);
  assert.equal(checkedBody, current);
});

for (const [scenario, body] of [
  ['undated heading', description(heading)],
  ['first release without a compare link', description('## 1.3.0 (2026-12-08)')],
  ['different version', description(dated.replace('[1.3.0]', '[1.2.0]'))],
  ['different target tag', description(dated.replace('...v1.3.0', '...v1.4.0'))],
  ['different repository', description(dated.replace('/wrager/', '/other/'))],
  ['manual heading after the notes marker', description(NOTES_START)],
  ['missing separator', dated],
]) {
  test(`ensure skips the version heading update for ${scenario}`, async (t) => {
    const { reads, writes, checkedBody } = await runEnsure(t, body);
    assert.deepEqual(reads, [undefined]);
    assert.deepEqual(writes, []);
    assert.equal(checkedBody, body);
  });
}
