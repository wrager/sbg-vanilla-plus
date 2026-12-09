function withoutHeadingDate({ body, title }, repository) {
  const separator = /^---\r?\n/m.exec(body);
  if (!separator) return body;
  const sectionStart = separator.index + separator[0].length;
  const version = title.slice('chore(main): release '.length);
  const linkStart = RegExp.escape(`## [${version}](https://github.com/${repository}/compare/v`);
  const linkEnd = RegExp.escape(`...v${version})`);
  const heading = new RegExp(
    String.raw`^((?:[ \t]*\r?\n)*${linkStart}\d+\.\d+\.\d+${linkEnd}) \(\d{4}-\d{2}-\d{2}\)(?=\r?\n|$)`,
  );
  return body.slice(0, sectionStart) + body.slice(sectionStart).replace(heading, '$1');
}

export async function removeReleaseHeadingDate(client, pull) {
  if (withoutHeadingDate(pull, client.repository) === pull.body) return pull;
  const current = await client.find(pull.number);
  const body = withoutHeadingDate(current, client.repository);
  if (body === current.body) return current;
  return client.request(`/pulls/${current.number}`, { method: 'PATCH', body: { body } });
}
