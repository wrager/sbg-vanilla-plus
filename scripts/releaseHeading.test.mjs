import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractNotes, main, NOTES_END, NOTES_START, ReleaseNotes } from './releaseNotes.mjs';

const repository = 'wrager/example';
const version = '1.3.0';
const heading = '## [1.3.0](https://github.com/wrager/example/compare/v1.2.0...v1.3.0)';
const dated = `${heading} (2026-12-08)`;
const title = `chore(main): release ${version}`;
const initialMain = 'a'.repeat(40);
const nextMain = 'b'.repeat(40);
const marker = (sha) => `<!-- release-source: ${sha} -->`;
const draftDigest = (body) => hash('sha256', `69\n${body.replaceAll('\r\n', '\n')}`);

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

async function runEnsure(
  t,
  listedBody,
  currentBody = listedBody,
  { source, remoteMain = source, generated, previous } = {},
) {
  const reads = [];
  const writes = [];
  const listed = { number: 69, title, body: listedBody };
  t.mock.method(ReleaseNotes.prototype, 'find', async (number) => {
    reads.push(number);
    return number === undefined ? listed : { ...listed, body: currentBody };
  });
  t.mock.method(ReleaseNotes.prototype, 'request', async (path, options) => {
    if (path === '/git/ref/heads/main') return { object: { type: 'commit', sha: remoteMain } };
    writes.push({ path, ...options });
    return { ...listed, body: options.body.body };
  });
  const status = t.mock.method(ReleaseNotes.prototype, 'status', async () => {});
  await main(['ensure'], {
    GITHUB_REPOSITORY: repository,
    RELEASE_SOURCE_SHA: source,
    RELEASE_GENERATED_PR: generated && JSON.stringify(generated),
    RELEASE_PRIOR_DRAFT: previous,
  });
  return { reads, writes, checkedBody: status.mock.calls[0].arguments[0].body };
}

function withReleaseSource(body, sha) {
  return body.replace('---', `${marker(sha)}\r\n\r\n---`);
}

const automatic = '### Bug Fixes\r\n\r\n* Adjust labels (#31).';
const generatedBody = ['Release Please', '---', '', dated, '', automatic, '', '---', 'Footer'].join(
  '\r\n',
);
const todo = 'TODO. Сверьте список изменений и удалите эту строку после согласования заметок.';

test('generated draft surrounds the automatic release list with editable notes and requires review', async (t) => {
  const { checkedBody } = await runEnsure(t, generatedBody, generatedBody, {
    source: initialMain,
    generated: { number: 69, body: generatedBody.replaceAll('\r\n', '\n') },
  });
  const expected = withReleaseSource(
    generatedBody
      .replace(dated, heading)
      .replace(automatic, [NOTES_START, todo, '', automatic, NOTES_END].join('\r\n')),
    initialMain,
  );
  assert.equal(checkedBody, expected);
  assert.throws(() => extractNotes(checkedBody), /placeholder/);
  assert.equal(extractNotes(checkedBody.replace(todo, '')), automatic.replaceAll('\r\n', '\n'));
});

test('generated draft recovers after an interrupted initialization if the body still matches preflight', async (t) => {
  const { checkedBody } = await runEnsure(t, generatedBody, generatedBody, {
    source: initialMain,
    previous: draftDigest(generatedBody),
  });
  assert.ok(checkedBody.includes(NOTES_START));
  assert.ok(checkedBody.includes(automatic));
  assert.throws(() => extractNotes(checkedBody), /placeholder/);
});

test('generated draft recovery preserves a concurrent body edit', async (t) => {
  const current = generatedBody.replace(automatic, 'Ручной список.');
  const { checkedBody } = await runEnsure(t, generatedBody, current, {
    previous: draftDigest(generatedBody),
  });
  assert.equal(checkedBody, current.replace(dated, heading));
});

for (const [scenario, previousSha] of [
  ['new main commit', initialMain],
  ['migration without a source marker', undefined],
]) {
  test(`unchanged manual notes require review again for ${scenario}`, async (t) => {
    const approved = description(heading, 'Согласованный список.');
    const previous = previousSha ? withReleaseSource(approved, previousSha) : approved;
    const { checkedBody } = await runEnsure(t, previous, previous, {
      source: nextMain,
      previous: draftDigest(previous),
    });
    assert.throws(() => extractNotes(checkedBody), /placeholder/);
    const compare = previousSha
      ? ` [Добавленные изменения](https://github.com/${repository}/compare/${previousSha}...${nextMain})`
      : '';
    assert.equal(
      checkedBody,
      withReleaseSource(approved, nextMain).replace(
        NOTES_START,
        `${NOTES_START}\r\n${todo}${compare}\r\n`,
      ),
    );
  });
}

test('changed manual notes keep their concurrent edit when rechecking the range', async (t) => {
  const listed = withReleaseSource(description(heading), initialMain);
  const current = withReleaseSource(
    description(heading, 'Свежий согласованный текст.'),
    initialMain,
  );
  const { checkedBody } = await runEnsure(t, listed, current, {
    source: nextMain,
    previous: draftDigest(listed),
  });
  assert.equal(checkedBody, current.replace(marker(initialMain), marker(nextMain)));
});

for (const [scenario, body] of [
  ['unfinished draft', description(heading, todo)],
  ['two note blocks', description(heading, `${NOTES_END}\r\n${NOTES_START}`)],
]) {
  test(`changed manual notes preserve the existing ${scenario}`, async (t) => {
    const { checkedBody } = await runEnsure(t, body, body, {
      source: nextMain,
      previous: draftDigest(body),
    });
    assert.equal(checkedBody, withReleaseSource(body, nextMain));
  });
}

for (const [scenario, current, number] of [
  ['manually edited text', generatedBody.replace(automatic, 'Ручной список.'), 69],
  ['existing notes', description(dated), 69],
  ['incomplete notes block', generatedBody.replace(automatic, NOTES_START), 69],
  ['another release PR', generatedBody, 70],
]) {
  test(`generated draft preserves ${scenario}`, async (t) => {
    const { checkedBody } = await runEnsure(t, generatedBody, current, {
      generated: { number, body: scenario === 'manually edited text' ? generatedBody : current },
    });
    assert.equal(checkedBody, current.replace(dated, heading));
  });
}

for (const [scenario, body, remoteMain, skip] of [
  ['same range', withReleaseSource(description(heading), initialMain), initialMain, true],
  ['new main commit', withReleaseSource(description(heading), initialMain), nextMain, false],
  ['previously unmarked PR', description(heading), initialMain, false],
  ['marker inside manual notes', description(heading, marker(initialMain)), initialMain, false],
  ['no release PR', undefined, initialMain, false],
]) {
  test(`release source chooses whether to refresh the PR for ${scenario}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'release-source-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const output = join(directory, 'outputs');
    t.mock.method(ReleaseNotes.prototype, 'find', async () =>
      body ? { number: 69, body } : undefined,
    );
    t.mock.method(ReleaseNotes.prototype, 'request', async (path) => {
      assert.equal(path, '/git/ref/heads/main');
      return { object: { type: 'commit', sha: remoteMain } };
    });
    await main(['release-source'], {
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: initialMain,
    });
    const previous = body && !skip ? draftDigest(body) : '';
    assert.equal(
      readFileSync(output, 'utf8'),
      `sha=${remoteMain}\nskip=${skip}\nprevious=${previous}\n`,
    );
  });
}

test('ensure records the processed main revision outside notes in the same update', async (t) => {
  const expected = withReleaseSource(description(heading, 'Новые заметки.'), nextMain);
  const { writes, checkedBody } = await runEnsure(
    t,
    description(dated),
    withReleaseSource(description(dated, 'Новые заметки.'), initialMain),
    { source: nextMain },
  );
  assert.deepEqual(writes, [{ method: 'PATCH', path: '/pulls/69', body: { body: expected } }]);
  assert.equal(checkedBody, expected);
});

test('ensure leaves the range unmarked if main advances while Release Please runs', async (t) => {
  const { checkedBody } = await runEnsure(t, description(dated), description(dated), {
    source: initialMain,
    remoteMain: nextMain,
  });
  assert.equal(checkedBody, description(heading));
});

test('ensure preserves the manual body without a write on a repeated run', async (t) => {
  const current = withReleaseSource(description(heading, 'Отредактировано.'), initialMain);
  const { writes, checkedBody } = await runEnsure(t, current, current, { source: initialMain });
  assert.deepEqual(writes, []);
  assert.equal(checkedBody, current);
});

test('release workflow checks the range before Release Please and refreshes the PR afterwards', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  const releaseJob = workflow.split('\n  publish:')[0];
  assert.match(
    releaseJob,
    /uses: actions\/checkout@[^]*run: node scripts\/releaseNotes\.mjs release-source[^]*uses: googleapis\/release-please-action@/,
  );
  assert.match(
    releaseJob,
    /skip-github-pull-request: \$\{\{ steps\.source\.outputs\.skip \}\}[^]*run: node scripts\/releaseNotes\.mjs ensure/,
  );
  assert.match(releaseJob, /RELEASE_SOURCE_SHA: \$\{\{ steps\.source\.outputs\.sha \}\}/);
  assert.match(releaseJob, /RELEASE_GENERATED_PR: \$\{\{ steps\.release\.outputs\.pr \}\}/);
  assert.match(releaseJob, /RELEASE_PRIOR_DRAFT: \$\{\{ steps\.source\.outputs\.previous \}\}/);
  assert.doesNotMatch(releaseJob, /skip-github-release:|ref:.*pull/);
});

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
