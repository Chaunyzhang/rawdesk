import { execFile, fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalJson, macOSLayout } from '@rawdesk/contracts/base';
import type { SignedProof } from '@rawdesk/contracts/owner';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it, vi } from 'vitest';
import { presentOwner } from '../../src/owner-output.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const engineRequire = createRequire(join(repo, 'apps/engine/package.json'));

// The simulated presence helper stands in for the macOS bin/rawdesk-owner program; Windows and
// Linux confirm through the system owner service, covered by test/stage-3/fxb/owner-service.test.ts.
it.runIf(process.platform === 'darwin')('runs owner commands through the CLI entry point with an agent environment and a separately confirmed registration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-cli-'));
  const instance = { deviceId: 'mac', instanceId: 'test' };
  const target = { ...instance, worldId: 'sample' };
  const root = macOSLayout.instanceRoot(dir, instance.instanceId);
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const launch = randomUUID();
  const listeners: Awaited<ReturnType<typeof listenLocal>>[] = [];
  let child: ReturnType<typeof fork> | undefined;
  let closed: Promise<unknown> | undefined;
  let db: DatabaseSync | undefined;
  try {
    const path = macOSLayout.worldDatabase(root, target.worldId);
    mkdirSync(dirname(path), { recursive: true });
    db = engineRequire('@rawdesk/sqlite-store/world-db').openWorldDatabase({ path, world: target }) as DatabaseSync;
    const putOrgRow = db.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)');
    putOrgRow.run('organization.world', target.worldId, JSON.stringify({
      world: target, organization: { archived: false, values: { executionScope: { scope: 'world', worldId: target.worldId }, relations: [] } },
    }));
    putOrgRow.run('organization.node', 'sales', JSON.stringify({
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: target.worldId, scopeId: 'sales' } } },
    }));
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const app = join(dir, 'apps/cli');
    mkdirSync(join(dir, 'bin'));
    cpSync(join(repo, 'apps/cli/target/src'), join(app, 'target/src'), { recursive: true });
    cpSync(join(repo, 'apps/cli/package.json'), join(app, 'package.json'));
    symlinkSync(join(repo, 'apps/cli/node_modules'), join(app, 'node_modules'), 'dir');
    const simulator = readFileSync(new URL('./presence.cjs', import.meta.url), 'utf8');
    writeFileSync(join(dir, 'bin/rawdesk-owner'), '#!' + process.execPath + '\n' + simulator, { mode: 0o755 });
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
    const registration = { controlId: 'control-' + createHash('sha256').update(point).digest('hex'), publicKey: point.toString('base64') };
    const mode = (value: string) => writeFileSync(join(root, 'simulator.json'), JSON.stringify({
      registration, mode: value, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    }));
    const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: dir };
    child = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=test'],
      { cwd: root, execArgv: [], env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr!.on('data', chunk => { stderr += chunk; });
    closed = once(child, 'close');
    const ready = Promise.race([once(child, 'message'), closed.then(() => { throw new Error(stderr); })]);
    child.send({ instance, endpoint, launch, presets: '', previous: [], buildId: 'test',
      build: { buildId: 'test', artifactDigest: '1'.repeat(64) } });
    await ready;
    let selected: string = launch;
    listeners.push(await listenLocal(endpoint, 'supervisor', async function* () { yield { ...instance, engineLaunchId: selected }; }));
    const run = (args: string[], json = true, agent = true) => new Promise<{ code: number; output: string }>((resolve, reject) => {
      execFile(process.execPath, [join(app, 'target/src/main.js'), '--instance=test', 'owner', ...args,
        '--world', 'sample', ...(json ? ['--json'] : [])],
      { env: { ...env, RAWDESK_INSTANCE: 'test', RAWDESK_INSTANCE_ROOT: root, ...(agent && { RAWDESK_SESSION_TOKEN: 'agent-session' }) } },
      (error, stdout, err) => {
        if (!stdout.trim()) return reject(new Error(err || String(error)));
        resolve({ code: Number(error?.code ?? 0), output: stdout.trim() });
      });
    });
    const result = async (args: string[], code = 0) => {
      const reply = await run(args);
      expect(reply.code, reply.output).toBe(code);
      return JSON.parse(reply.output);
    };
    const grant = { scope: 'node', worldId: 'sample', scopeId: 'sales', execution: instance, credentialRef: 'sales-key', granted: true };
    const set = (name: string, params: object, version = 0) => [name, '--params', JSON.stringify(params), '--expected-version', String(version)];
    const grantArgs = set('set-grant', { grant });
    const list = async () => (await engineAt(endpoint, launch).query({ protocolMajor: 1, commandId: randomUUID(),
      method: 'privacy.listGrants', target, params: { scope: 'node', worldId: 'sample', scopeId: 'sales' } })).grants;
    mode('cancel');
    expect(await result(grantArgs, 1)).toEqual({ status: 'cancelled' });
    expect(existsSync(join(root, 'owner-control.json'))).toBe(false);
    mode('approve');
    const initial = await run(grantArgs, true, false);
    expect(initial.code, initial.output).toBe(0);
    expect(JSON.parse(initial.output)).toMatchObject({ status: 'applied', result: { version: 1 } });
    expect(JSON.parse(readFileSync(join(root, 'owner-control.json'), 'utf8'))).toEqual(registration);
    expect(await list()).toMatchObject([{ grant, version: 1 }]);
    const revoke = set('set-grant', { grant: { ...grant, granted: false } }, 1);
    mode('cancel');
    expect(await result(revoke, 1)).toEqual({ status: 'cancelled' });
    mode('old');
    expect(await result(revoke, 1)).toMatchObject({ error: 'PROTOCOL_UNSUPPORTED', version: 1, hint: expect.stringContaining('桌面') });
    mode('error-exit');
    expect(await result(revoke, 1)).toEqual({ status: 'failed', error: 'OWNER_KEY_UNAVAILABLE' });
    mode('wrong');
    expect(await result(revoke, 1)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(engineAt(endpoint, launch).command({ protocolMajor: 1, method: 'privacy.setGrant', commandId: randomUUID(),
      target, expectedVersion: 1, params: { grant: { ...grant, granted: false } } })).rejects.toHaveProperty('error.code');
    expect(await list()).toMatchObject([{ grant, version: 1 }]);
    mode('approve');
    expect(await result(revoke)).toMatchObject({ status: 'applied', result: { version: 2 } });
    expect((await list())[0].grant.granted).toBe(false);
    expect(await result(set('set-limit', { limit: { limit: 1250000, scope: { kind: 'world', scopeId: 'sample', currency: 'USD' } } })))
      .toMatchObject({ status: 'applied' });
    expect(await run(set('set-rules', { rules: [] }), false)).toMatchObject({ code: 0, output: expect.stringMatching(/^applied /) });

    // The live managed action belongs to the holder. Use a frozen card peer
    // here to inspect exactly what both decision commands send on the public wire.
    selected = 'approval-peer';
    const binding = { actionId: 'action', operation: 'merge', target: { kind: 'pullRequestMerge',
      pullRequest: { repository: 'org/repo', number: 42 }, targetBranch: 'main', headSha: 'a'.repeat(40) } };
    const bindingDigest = createHash('sha256').update(canonicalJson(binding)).digest('hex');
    const sent: string[] = [];
    listeners.push(await listenLocal(endpoint, selected, async function* ({ request }) {
      if (request.method === 'approvals.read') {
        yield { approval: { actionId: 'action', approvalId: 'pr' }, action: { binding, bindingDigest }, version: 3 };
      } else if (request.method === 'owner.challenge') {
        yield { status: 'applied', result: { world: target, controlId: registration.controlId, challengeId: randomUUID(),
          expiresAtMs: Date.now() + 60_000, request: request.params } };
      } else {
        const { proof, ...params } = request.params;
        const signed = proof as SignedProof;
        expect(verify('sha256', Buffer.from(canonicalJson(signed.challenge)), publicKey, Buffer.from(signed.signature, 'base64'))).toBe(true);
        expect(params).toEqual({ approvalId: 'pr', actionId: 'action', bindingDigest, ...(request.method === 'approvals.reject' && { reason: 'hold' }) });
        expect(request.expectedVersion).toBe(3);
        sent.push(request.method);
        yield { status: 'applied', result: {} };
      }
    }));
    expect(await result(['reject', '--approval', 'pr'], 1)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await result(['approve', '--approval', 'pr']);
    await result(['reject', '--approval', 'pr', '--reason', 'hold']);
    expect(sent).toEqual(['approvals.approve', 'approvals.reject']);
    expect(readFileSync(join(root, 'prompts'), 'utf8').trim().split('\n').filter(op => op === 'enroll')).toHaveLength(2);
  } finally {
    for (const listener of listeners) await listener.close();
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    db?.close();
    if (existsSync(root)) rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it('reports a local missing file without suggesting desktop confirmation', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const failed = async () => { throw Object.assign(new Error('missing registration directory'), { code: 'ENOENT' }); };
    expect(await presentOwner(failed, true)).toBe(1);
    expect(JSON.parse(output.mock.calls[0]![0])).toEqual({ status: 'failed', error: 'ENOENT' });
  } finally { output.mockRestore(); }
});
