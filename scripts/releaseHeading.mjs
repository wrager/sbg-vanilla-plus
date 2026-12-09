import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

const releaseSeparator = /^(?:<!-- release-source: ([a-f0-9]{40}) -->(?:\r?\n){2})?---(\r?\n)/m;
export const NOTES_START = '<!-- release-notes:start -->';
export const NOTES_END = '<!-- release-notes:end -->';
const reviewPrompt =
  'TODO. Сверьте список изменений и удалите эту строку после согласования заметок.';

export function draftDigest({ number, body }) {
  return hash('sha256', `${number}\n${body.replaceAll('\r\n', '\n')}`);
}

async function mainRevision(client) {
  const { object } = await client.request('/git/ref/heads/main');
  assert.equal(object.type, 'commit', 'Expected main to point to a commit');
  assert.match(object.sha, /^[a-f0-9]{40}$/, 'Invalid main revision');
  return object.sha;
}

export async function releaseSource(client) {
  const pull = await client.find(undefined, true);
  const sha = await mainRevision(client);
  const skip = releaseSeparator.exec(pull?.body)?.[1] === sha;
  return { sha, skip, previous: pull?.body && !skip ? draftDigest(pull) : '' };
}

function editableDraft(section, newline, version) {
  const lines = section.split(newline);
  const heading = lines.findIndex((line) => line.trim());
  const footer = lines.lastIndexOf('---');
  const versionHeading = new RegExp(
    String.raw`^## (?:\[${RegExp.escape(version)}\]\(|${RegExp.escape(version)}(?: |$))`,
  );
  if (heading < 0 || footer <= heading || !versionHeading.test(lines[heading])) return section;
  const first = lines.findIndex((line, index) => index > heading && index < footer && line.trim());
  if (first < 0) return section;
  const last = lines.findLastIndex((line, index) => index < footer && line.trim());
  lines.splice(last + 1, 0, NOTES_END);
  lines.splice(first, 0, NOTES_START, reviewPrompt, '');
  return lines.join(newline);
}

function reopenNotes(section, newline, repository, previous, source) {
  const start = section.indexOf(NOTES_START);
  const end = section.indexOf(NOTES_END);
  if (
    start < 0 ||
    end <= start ||
    start !== section.lastIndexOf(NOTES_START) ||
    end !== section.lastIndexOf(NOTES_END)
  )
    return section;
  const insert = start + NOTES_START.length;
  if (/\b(?:TODO|TBD|FIXME)\b/i.test(section.slice(insert, end))) return section;
  const compare =
    previous && source
      ? ` [Добавленные изменения](https://github.com/${repository}/compare/${previous}...${source})`
      : '';
  return (
    section.slice(0, insert) + newline + reviewPrompt + compare + newline + section.slice(insert)
  );
}

function releaseDescription(pull, repository, source, draft) {
  const { body, title } = pull;
  const separator = releaseSeparator.exec(body);
  if (!separator) return body;
  const newline = separator[2];
  const divider = source
    ? `<!-- release-source: ${source} -->${newline}${newline}---${newline}`
    : separator[0];
  const sectionStart = separator.index + separator[0].length;
  const version = title.slice('chore(main): release '.length);
  const linkStart = RegExp.escape(`## [${version}](https://github.com/${repository}/compare/v`);
  const linkEnd = RegExp.escape(`...v${version})`);
  const heading = new RegExp(
    String.raw`^((?:[ \t]*\r?\n)*${linkStart}\d+\.\d+\.\d+${linkEnd}) \(\d{4}-\d{2}-\d{2}\)(?=\r?\n|$)`,
  );
  let section = body.slice(sectionStart).replace(heading, '$1');
  if (draft.digest && draftDigest(pull) === draft.digest) {
    if (!body.includes(NOTES_START) && !body.includes(NOTES_END)) {
      section = editableDraft(section, newline, version);
    } else if (draft.previous) {
      section = reopenNotes(section, newline, repository, separator[1], source);
    }
  }
  return body.slice(0, separator.index) + divider + section;
}

export async function refreshReleaseDescription(client, pull, sourceSha, draft) {
  const source = sourceSha && (await mainRevision(client)) === sourceSha ? sourceSha : undefined;
  if (releaseDescription(pull, client.repository, source, draft) === pull.body) return pull;
  const current = await client.find(pull.number);
  const body = releaseDescription(current, client.repository, source, draft);
  if (body === current.body) return current;
  return client.request(`/pulls/${current.number}`, { method: 'PATCH', body: { body } });
}
