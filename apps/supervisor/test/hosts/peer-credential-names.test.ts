import { expect, it } from 'vitest';
import { credentialNamesMatch } from '../../src/peer-host.js';

it('takes the variables a chosen MCP server adds next to the account, and refuses any other change to the account names', () => {
  const declared = { ref: 'ACCOUNT_TOKEN' };
  expect(credentialNamesMatch(declared, { ref: 'ACCOUNT_TOKEN' })).toBe(true);
  expect(credentialNamesMatch(declared, { ref: 'ACCOUNT_TOKEN', billing: 'MCP_SECRET_0123456789ABCDEF' })).toBe(true);
  expect(credentialNamesMatch({}, { billing: 'MCP_SECRET_0123456789ABCDEF' })).toBe(true);
  // A renamed or dropped account credential, or an added one under any other name, is not the world host's to choose.
  expect(credentialNamesMatch(declared, { ref: 'MCP_SECRET_0123456789ABCDEF' })).toBe(false);
  expect(credentialNamesMatch(declared, {})).toBe(false);
  expect(credentialNamesMatch(declared, { ref: 'ACCOUNT_TOKEN', billing: 'PATH' })).toBe(false);
});
