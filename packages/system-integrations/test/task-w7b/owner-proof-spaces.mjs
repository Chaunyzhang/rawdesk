import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../../../../scripts/build.mjs';
import { buildOwnerProof } from '../../../../scripts/package-macos.mjs';

test('builds and loads owner-proof from an Application Support checkout', { skip: process.platform !== 'darwin' }, t => {
  const temp = mkdtempSync(join(tmpdir(), 'rawdesk-owner-proof-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'Library/Application Support/RawDesk/instances/test/.build-test/source');
  const native = 'packages/system-integrations/native/macos';
  const owner = join(native, 'owner');
  const ipc = join(native, 'key-agent/Sources/KeyAgentIPC');
  cpSync(join(root, owner), join(checkout, owner), {
    recursive: true, filter: path => path !== join(root, owner, 'build'),
  });
  cpSync(join(root, ipc), join(checkout, ipc), { recursive: true });

  const cache = 'target/electron-headers';
  if (existsSync(join(root, cache))) cpSync(join(root, cache), join(checkout, cache), { recursive: true });
  const binary = buildOwnerProof(join(checkout, owner), join(checkout, cache));
  const addon = createRequire(import.meta.url)(binary);
  assert.equal(typeof addon.enrollControl, 'function');
  assert.equal(typeof addon.confirmAndSign, 'function');
});
