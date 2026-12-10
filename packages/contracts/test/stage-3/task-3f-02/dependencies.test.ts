import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const directory = new URL('.', import.meta.resolve('@rawdesk/contracts/schema/base.json'));
function references(file: string) {
  const refs = new Set<string>();
  JSON.parse(readFileSync(new URL(file, directory), 'utf8'), (key, value) => {
    if (key === '$ref' && !value.startsWith('#')) refs.add(value.split('#')[0]);
    return value;
  });
  return [...refs].sort();
}
function reachable(first: string) {
  const files = new Set([first]);
  for (const file of files) for (const ref of references(file)) files.add(ref);
  return [...files].sort();
}

it('exports the reachable documents and the synchronous validator for every schema group', async () => {
  for (const file of readdirSync(directory).filter(name => name.endsWith('.json'))) {
    const { getValidator, schemaFiles } = await import('@rawdesk/contracts/' + file.slice(0, -5) + '/validate');
    expect(schemaFiles, file).toEqual(reachable(file));
    expect(getValidator().schema.$id).toBe(file);
  }
});
