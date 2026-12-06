import { expect, it } from 'vitest';
// @ts-expect-error The executable build script is plain ESM.
import { installedAgentHash } from '../../../../../scripts/build-owner-proof.mjs';

it('takes the fixed agent pin only from the selected fresh installation receipt', () => {
  const commit = 'a'.repeat(40), tree = 'b'.repeat(40), hash = 'c'.repeat(40);
  const selection = { instance: 'dev-one', commit, tree };
  const receipt = `Installed dev-one chaunyzhang/rawdesk ${commit} tree ${tree} CDHash ${hash}`;
  expect(installedAgentHash(receipt, selection)).toBe(hash);
  for (const line of [receipt.replace('dev-one', 'prod'), receipt.replace(tree, commit),
    receipt.replace(commit, tree), receipt.replace(hash, 'unverified'), 'Existing installation']) {
    expect(installedAgentHash(line, selection)).toBeUndefined();
  }
});
