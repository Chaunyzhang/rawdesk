import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';

it.runIf(process.platform === 'darwin')('displays the signed credits switch, account and amount before invoking presence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'credits-confirm-'));
  try {
    const source = new URL('../../../native/macos/key-agent/', import.meta.url);
    copyFileSync(new URL('Package.swift', source), join(dir, 'Package.swift'));
    cpSync(new URL('Sources', source), join(dir, 'Sources'), { recursive: true });
    copyFileSync(new URL('../../task-s1owner/main.swift', import.meta.url), join(dir, 'Sources/RawDeskKeyAgent/main.swift'));
    const options = { cwd: dir, encoding: 'utf8' as const, env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(dir, 'modules') } };
    const args = ['build', '-j', '2', '--disable-sandbox', '--cache-path', join(dir, 'cache'), '--product', 'RawDeskKeyAgent'];
    execFileSync('/usr/bin/swift', args, options);
    const product = join(execFileSync('/usr/bin/swift', [...args, '--show-bin-path'], options).trim(), 'RawDeskKeyAgent');
    const confirm = (payload: object) => JSON.parse(execFileSync(product, [], { input: JSON.stringify(payload), encoding: 'utf8' }));
    const company = { instanceId: 'test', companyId: 'C', deviceId: 'D' };
    for (const enabled of [true, false, undefined]) {
      const scope = { kind: 'accountCredits', scopeId: 'bound-account', currency: 'CREDIT' };
      const limit = { scope, limit: 1_250_000, ...(enabled !== undefined && { creditsEnabled: enabled }) };
      const details = canonicalJson({ method: 'budget.setLimit', target: company, params: { limit }, expectedVersion: 2 });
      const operationDigest = createHash('sha256').update(details).digest('hex');
      const request = { operation: 'budget.setLimit', targetId: 'budget.limit:accountCredits:bound-account', targetVersion: 2, operationDigest };
      const challenge = canonicalJson({ company, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Date.now() + 60_000, request });
      const result = confirm({ challenge, packet: { details } });
      expect(result.signed).toBe(true);
      for (const text of [enabled ? 'credits：开启' : 'credits：关闭', 'bound-account', '1.25 CREDIT']) expect(result.prompt).toContain(text);
      expect(confirm({ challenge, shown: operationDigest })).toEqual({ signed: false, error: 'PROTOCOL_UNSUPPORTED' });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
