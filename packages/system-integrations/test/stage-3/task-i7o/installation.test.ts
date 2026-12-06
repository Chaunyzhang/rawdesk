import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error The executable build script is plain ESM.
import { installEnvironment, installedAgentHash, installRepository } from '../../../../../scripts/build-owner-proof.mjs';

it('passes only absolute unwrapped PATH entries and removes inherited instance variables', () => {
  const root = mkdtempSync(join(tmpdir(), 'owner-install-env-'));
  try {
    const tools = join(root, 'tools'), wrapped = join(root, 'wrapped');
    mkdirSync(tools);
    mkdirSync(wrapped);
    writeFileSync(join(wrapped, '.rawdesk-wrapper'), '');
    const PATH = ['', root, '.', wrapped, './node_modules/.bin', tools, ''].join(delimiter);
    const inherited = Object.freeze({ PATH, LANG: 'C', RAWDESK_INSTANCE_ID: 'prod', RAWDESK_DEV_OWNER_PROOF: 'other' });
    expect(installEnvironment(inherited)).toEqual({ PATH: [root, tools].join(delimiter), LANG: 'C' });
    expect(() => installEnvironment({ PATH: wrapped })).toThrow('PATH');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('uses the installer GitHub origin forms for forks and sandbox checkouts', () => {
  for (const origin of ['https://github.com/My-Fork/RawDesk-Sandbox.git', 'git@github.com:My-Fork/RawDesk-Sandbox',
    'ssh://git@github.com/My-Fork/RawDesk-Sandbox.git']) {
    expect(installRepository(origin)).toBe('my-fork/rawdesk-sandbox');
  }
  for (const origin of ['https://example.org/a/b', 'https://github.com/a/b/', 'https://github.com/a/.git',
    'https://github.com/a/..', 'https://github.com/a/b.git.git']) {
    expect(() => installRepository(origin)).toThrow();
  }
});

it('takes the fixed agent pin only from the selected fresh installation receipt', () => {
  const commit = 'a'.repeat(40), tree = 'b'.repeat(40), hash = 'c'.repeat(40);
  const selection = { instance: 'dev-one', repository: 'my-fork/rawdesk-sandbox', commit, tree };
  const receipt = `Installed dev-one my-fork/rawdesk-sandbox ${commit} tree ${tree} CDHash ${hash}`;
  expect(installedAgentHash(receipt, selection)).toBe(hash);
  for (const line of [receipt.replace('dev-one', 'prod'), receipt.replace(tree, commit),
    receipt.replace('my-fork/rawdesk-sandbox', 'chaunyzhang/rawdesk'), receipt.replace(commit, tree),
    receipt.replace(hash, 'unverified'), 'Existing installation']) {
    expect(installedAgentHash(line, selection)).toBeUndefined();
  }
});
