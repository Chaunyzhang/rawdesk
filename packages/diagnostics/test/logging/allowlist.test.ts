import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { exportBundle } from '../../src/bundle.js';
import { setHomeForTest } from '../../src/fields.js';
import { createDiagnostics } from '../../src/log.js';
import { logs } from '../../src/query.js';

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? allFiles(path) : [path];
  });
}

it('keeps paths, message bodies and secrets out of logs, traces and the diagnostic bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-allow-'));
  const home = '/Users/someone-private';
  setHomeForTest(home);
  try {
    const now = Date.parse('2026-12-11T08:00:00Z');
    const diagnostics = createDiagnostics({ root, component: 'engine', build: 'b1', launchId: 'launch-1', now: () => now });
    const secret = 'sk-ant-api03-SECRETSECRETSECRET';
    const body = 'customer asked about the merger';
    const error = Object.assign(new Error(`open ${home}/Clients/Acme/plan.md failed: ${body} token=${secret}`), { code: 'ENOENT' });
    error.stack = `Error: ${error.message}\n    at readPlan (${home}/rawdesk/apps/engine/src/plan.ts:12:3)\n    at https://mcp.example.com/u/123?token=${secret}`;
    const request = { method: 'conversation.send', commandId: 'cmd-1', kind: 'command' as const, result: 'received', durationMs: 4,
      params: { body, path: home + '/Clients/Acme' } };
    diagnostics.op(request);
    diagnostics.op({ ...request, commandId: home + '/not-an-id' });
    diagnostics.op({ ...request, method: 'tools.call', toolName: home + '/Clients/Acme', pluginId: secret, roleId: body });
    diagnostics.fault(error, { commandId: 'cmd-1', segment: 'engine.command' });
    diagnostics.span('engine.command', { commandId: 'cmd-1', correlationId: secret }).end('received');
    await diagnostics.flush();

    const written = allFiles(join(root, 'logs')).map(file => readFileSync(file, 'utf8')).join('\n');
    const bundle = join(root, 'bundle.jsonl.gz');
    await exportBundle(root, bundle, { since: now - 60_000, until: now + 60_000 });
    const exported = gunzipSync(readFileSync(bundle)).toString('utf8');
    for (const text of [written, exported]) {
      expect(text).not.toContain(home);
      expect(text).not.toContain('Clients');
      expect(text).not.toContain(body);
      expect(text).not.toContain(secret);
      expect(text).not.toContain('mcp.example.com/u');
    }
    const [fault] = (await logs(root, { since: 0, kind: 'fault' }));
    expect(fault).toMatchObject({ code: 'ENOENT', category: 'disk', at: 'src/plan.ts:12', commandId: 'cmd-1' });
    expect(fault!.stack).toContain('~/rawdesk/apps/engine/src/plan.ts:12:3');
  } finally { setHomeForTest(''); rmSync(root, { recursive: true, force: true }); }
});
