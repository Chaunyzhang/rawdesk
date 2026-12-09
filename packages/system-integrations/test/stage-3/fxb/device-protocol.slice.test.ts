import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('executes the fixed-agent device protocol with an isolated in-memory vault', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fxb-device-proof-'));
  const built = testFixture('key-agent-build');
  const objects = (target: string) => readdirSync(join(built, target)).filter(file => file.endsWith('.o')).map(file => join(built, target, file));
  try {
    const fixture = fileURLToPath(new URL('./device-proof.swift', import.meta.url)), binary = join(scratch, 'proof');
    // pnpm build already compiled the production Swift module and C IPC objects.
    execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-package-name', 'task_s1owner',
      '-module-cache-path', join(built, 'ModuleCache'), '-I', join(built, 'Modules'), '-I', join(built, 'KeyAgentIPC.build'),
      fixture, ...objects('KeyAgentSupport.build'), ...objects('KeyAgentIPC.build'), '-framework', 'Security', '-o', binary]);
    const der = Buffer.from(execFileSync(binary, [], { encoding: 'utf8' }).trim(), 'base64');
    const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
    expect(key.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    const nonce = Buffer.from('fixture TLS proof');
    expect(verify('sha256', nonce, createPublicKey(key), sign('sha256', nonce, key))).toBe(true);
    der.fill(0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 20_000);
