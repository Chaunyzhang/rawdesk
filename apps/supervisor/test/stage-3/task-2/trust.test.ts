import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { macOSLayout, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { isChallengeControl, ownerChallengeBytes, type DeviceOwnerChallenge,
  type OwnerChallenge } from '@rawdesk/contracts/owner';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it, vi } from 'vitest';
import { openDeviceTrust } from '../../../src/device-trust.js';
import { installLocalIdentity } from '../../../src/start.js';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const engine = createRequire(join(repo, 'apps/engine/package.json'));
const { companyPairings, requireCompanyPeer, reconnectCompanyPeer } = engine('@rawdesk/privacy/device-trust');
const { companyTrustPort, executeCompanyTrustChange, issueOwnerChallenge } = engine('@rawdesk/command-runtime/owner-authorize');
const { controls, maxControlIdBytes } = engine('./target/src/runtime/owner-control.js');
const { runOwnerCli } = engine(join(repo, 'apps/cli/target/src/owner.js'));
const { ensureOwnerRegistration } = engine(join(repo, 'apps/cli/target/src/owner-service.js'));

function setupControl(root: string, instanceId: string) {
  const endpoint = { instanceId, instanceRoot: join(root, instanceId, 'instances', instanceId) };
  const address = installLocalIdentity(endpoint);
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = keys.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  writeFileSync(join(endpoint.instanceRoot, 'owner-control.json'), JSON.stringify({ publicKey: point.toString('base64'), controlId }));
  return { endpoint, keys, control: { principal: 'owner', controlId, address } as const };
}

function signed<C extends DeviceOwnerChallenge | OwnerChallenge>(challenge: C, key: KeyObject) {
  return { challenge, signature: sign('sha256', ownerChallengeBytes(challenge), key).toString('base64') };
}

function fixture(root: string) {
  const host = setupControl(root, 'host'), executor = setupControl(root, 'executor');
  const company = { ...host.control.address, companyId: 'studio' };
  const hostPeer: TrustSubject = { peer: { address: host.control.address, mode: 'company', companyId: company.companyId,
    fingerprint: 'a'.repeat(64) }, connectionGeneration: 7 };
  const execPeer: TrustSubject = { peer: { address: executor.control.address, mode: 'executor', allowedCompanies: [company],
    fingerprint: 'b'.repeat(64) }, connectionGeneration: 7 };
  let time = 1000;
  const now = () => time;
  const path = macOSLayout.companyDatabase(host.endpoint.instanceRoot, company.companyId);
  mkdirSync(dirname(path), { recursive: true });
  const db = openCompanyDatabase({ path, company });
  const writer = companyTransactions(db, company);
  const caller = { principal: 'owner' as const, source: host.control.address, sourceGeneration: 1, subjectId: 'boss' };
  const registered = controls({ endpoint: host.endpoint, instance: host.control.address },
    new SharedArrayBuffer(4 + maxControlIdBytes + 65)).forCaller(caller);
  const pairings = companyPairings(company, now);
  const device = { port: openDeviceTrust(executor.endpoint, now) };
  const captured = device.port.exchange(device.port.issueCode(), hostPeer);
  const readCompany = { company, readRow(ref: { domain: string; id: string }) {
    const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
    return row && { version: row.version, value: JSON.parse(String(row.value_json)) };
  } };
  // One code exchange; each end records the identity observed on its own end of the link.
  pairings.observe(readCompany, { ...captured, subject: execPeer });
  const port = companyTrustPort(writer, caller, registered, pairings, now);
  const forDevice = device.port.localControl({ principal: 'owner', source: executor.control.address });
  const companyCommand = (cmd: WireCommandEnvelope) => {
    const receipt = cmd.method === 'owner.challenge' ? issueOwnerChallenge(writer, cmd, caller, registered, now)
      : executeCompanyTrustChange(writer, cmd, caller, registered, pairings, now);
    if (receipt.status === 'failed') throw { error: receipt.error };
    return receipt;
  };

  return { host, executor, hostPeer, execPeer, company, device, forDevice, db, writer, caller, registered, port, readCompany,
    pairings, captured, companyCommand, now, advance: (ms: number) => { time += ms; } };
}

async function withRoots(run: (r: ReturnType<typeof fixture>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'rd-owner-trust-'));
  try {
    const r = fixture(root);
    try { await run(r); }
    finally { r.device.port.close(); if (r.db.isOpen) r.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function rows(db: DatabaseSync, domain: string) {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain).map(row => JSON.parse(String(row.value_json)));
}

it('pairs both roots through the owner CLI, then revokes on the executor with the company closed', () => withRoots(async r => {
  const { host, executor, company, hostPeer, execPeer, device, db, forDevice } = r;
  const connected: string[] = [];
  const prompts: { method: string; params: { subject: TrustSubject }; target: object }[] = [];
  const services = {
    connectLocal: async (endpoint: object) => { expect(endpoint).toEqual(host.endpoint); connected.push('company');
      return { instance: host.control.address, command: r.companyCommand }; },
    connectSupervisor: async (endpoint: object) => { expect(endpoint).toEqual(executor.endpoint); connected.push('device');
      return { instance: executor.control.address,
      command: (cmd: Parameters<typeof device.port.command>[1]) => device.port.command(forDevice, cmd) }; },
    ensureOwnerRegistration,
    async signOwnerChallenge(endpoint: { instanceId: string }, challenge: OwnerChallenge | DeviceOwnerChallenge, details: string) {
      const local = endpoint.instanceId === 'host' ? host : executor;
      const parsed = JSON.parse(details);
      expect(isChallengeControl(local.control, parsed.target, challenge)).toBe(true);
      expect(createHash('sha256').update(details).digest('hex')).toBe(challenge.request.operationDigest);
      prompts.push(parsed);
      return signed(challenge, local.keys.privateKey);
    },
  };
  async function cli(onCompany: boolean, pair: boolean, version: number, generation = 7) {
    const local = onCompany ? host : executor;
    const subject = { ...(onCompany ? execPeer : hostPeer), connectionGeneration: generation };
    vi.stubEnv('RAWDESK_INSTANCE_ROOT', local.endpoint.instanceRoot);
    try {
      return await runOwnerCli(['owner', pair ? 'pair' : 'unpair', '--instance', local.endpoint.instanceId,
        ...(onCompany ? ['--company', company.companyId] : []),
        '--params', JSON.stringify({ subject, ...(pair && { pairingId: r.captured.pairingId }) }), '--expected-version', String(version)],
      (id: string) => expect(id).toBe(local.endpoint.instanceId), services);
    } finally { vi.unstubAllEnvs(); }
  }
  const first = await cli(true, true, 0), second = await cli(false, true, 0);
  expect([first.result.version, second.result.version]).toEqual([1, 1]);
  expect(prompts.map(p => [p.method, p.target, p.params.subject])).toEqual([
    ['devices.pair', company, execPeer], ['devices.pair', executor.control.address, hostPeer],
  ]);
  const live = { connectionGeneration: 7, trustVersion: 1 };
  expect(requireCompanyPeer(r.readCompany, execPeer, company, live)).toBe(1);
  expect(device.port.requirePeer(hostPeer, company, live)).toBe(1);
  const mismatch = expect.objectContaining({ error: expect.objectContaining({ code: 'PEER_IDENTITY_MISMATCH' }) });
  expect(() => device.port.requirePeer({ ...hostPeer, peer: { ...hostPeer.peer, fingerprint: 'c'.repeat(64) } }, company, live)).toThrow(mismatch);
  expect(() => requireCompanyPeer(r.readCompany, execPeer, { ...company, companyId: 'other' }, live))
    .toThrow(expect.objectContaining({ code: 'PEER_IDENTITY_MISMATCH' }));
  expect(() => device.port.requirePeer(hostPeer, company, { ...live, connectionGeneration: 8 })).toThrow();
  expect(() => requireCompanyPeer(r.readCompany, execPeer, company, { ...live, trustVersion: 0 })).toThrow();
  expect(rows(db, 'owner.decision')).toMatchObject([{ decisionId: first.result.decisionId, controlId: host.control.controlId }]);
  expect(rows(db, 'owner.audit')).toMatchObject([{ decisionId: first.result.decisionId, result: 'applied' }]);
  expect(rows(db, 'devices.trust')).toMatchObject([{ decisionId: first.result.decisionId, paired: true, peer: execPeer.peer }]);
  const next = { ...hostPeer, connectionGeneration: 8 };
  const link = device.port.reconnect(next, company);
  expect(device.port.requirePeer(next, company, link)).toBe(1);
  const reconnect = { protocolMajor: 1, commandId: randomUUID(), method: 'reconnect', target: company, params: {} };
  r.writer.commit(reconnect, r.caller, tx => {
    tx.apply(reconnectCompanyPeer(tx, { ...execPeer, connectionGeneration: 8 }, company));
    return { status: 'applied', commandId: reconnect.commandId, commitSequence: tx.commitSequence, result: {} };
  });
  await expect(cli(true, false, 1)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  await expect(cli(false, false, 1)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  const revoked = await cli(true, false, 1, 8);
  expect(revoked.result.version).toBe(2);
  expect(() => requireCompanyPeer(r.readCompany, execPeer, company, live)).toThrow();
  db.close();
  device.port.close();
  device.port = openDeviceTrust(executor.endpoint, r.now);
  const offline = await cli(false, false, 1, 8);
  expect(connected).toEqual(['company', 'device', 'company', 'device', 'company', 'device']);
  expect(offline.result.version).toBe(2);
  device.port.close();
  device.port = openDeviceTrust(executor.endpoint, r.now);
  expect(device.port.read(host.control.address)).toMatchObject({ version: 2, paired: false, decisionId: offline.result.decisionId });
  for (const generation of [7, 8]) {
    expect(() => device.port.requirePeer({ ...hostPeer, connectionGeneration: generation }, company, { ...live, connectionGeneration: generation }))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  }
  expect(() => device.port.reconnect({ ...hostPeer, connectionGeneration: 9 }, company))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  const files = readdirSync(executor.endpoint.instanceRoot).sort();
  expect(files).toEqual(['device-trust.jsonl', 'local-identity.json', 'owner-control.json']);
  const journal = readFileSync(join(executor.endpoint.instanceRoot, 'device-trust.jsonl'), 'utf8');
  const decisions = journal.trim().split('\n').map(line => JSON.parse(line).entry).filter(e => e.kind === 'decision');
  expect(decisions.map(e => [e.audit.decisionId, e.decision.controlId, e.decision.operation])).toEqual([
    [second.result.decisionId, forDevice.controlId, 'devices.pair'], [offline.result.decisionId, forDevice.controlId, 'devices.unpair'],
  ]);
  expect(journal).not.toContain('"signature"');
}));

it('requires the issued class, original signed bytes and the actual local control before either side commits', () => withRoots(async r => {
  const { device: { port }, executor, host, hostPeer, execPeer, company, forDevice } = r;
  const base = { protocolMajor: 1 as const, expectedVersion: 0, method: 'devices.pair' as const };
  const dev = { ...base, target: executor.control.address, commandId: 'dev-pair', params: { subject: hostPeer, pairingId: r.captured.pairingId } };
  const co = { ...base, target: company, commandId: 'co-pair', params: { subject: execPeer, pairingId: r.captured.pairingId } };
  const issue = { protocolMajor: 1 as const, commandId: 'issue', method: 'owner.challenge' as const };
  const devIssue = { ...issue, target: dev.target, params: trustChallengeRequest(dev) };
  const cd = await port.issue(forDevice, devIssue);
  const cc: OwnerChallenge = await r.port.issue(host.control, { ...issue, target: company, params: trustChallengeRequest(co) });
  const devSigned = { ...dev, params: { ...dev.params, proof: signed(cd, executor.keys.privateKey) } };
  const coSigned = { ...co, params: { ...co.params, proof: signed(cc, host.keys.privateKey) } };
  expect(await port.issue(forDevice, devIssue)).toEqual(cd);
  // Retain the right locally issued challenge, but sign the other class's bytes using the right local key.
  const fail = (code: string) => ({ error: { code } });
  await expect(port.consume(forDevice, { ...devSigned, params: { ...dev.params, proof: {
    challenge: cd, signature: signed(cc, executor.keys.privateKey).signature } } })).rejects.toMatchObject(fail('ACCESS_DENIED'));
  await expect(r.port.consume(host.control, { ...coSigned, params: { ...co.params, proof: {
    challenge: cc, signature: signed(cd, host.keys.privateKey).signature } } })).rejects.toMatchObject(fail('ACCESS_DENIED'));
  await expect(port.consume(forDevice, { ...devSigned, params: { ...dev.params, proof: signed(cd, host.keys.privateKey) } }))
    .rejects.toMatchObject(fail('ACCESS_DENIED'));
  for (const principal of ['role', 'device'] as const) {
    expect(() => port.command({ ...forDevice, principal }, devSigned)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  }
  const role = companyTrustPort(r.writer, { ...r.caller, principal: 'role' }, r.registered, r.pairings, r.now);
  await expect(role.consume(host.control, coSigned)).rejects.toMatchObject(fail('ACCESS_DENIED'));
  await expect(port.consume({ ...forDevice, controlId: 'other' }, devSigned)).rejects.toMatchObject(fail('ACCESS_DENIED'));
  await expect(port.consume(forDevice, { ...devSigned, params: { ...devSigned.params,
    subject: { ...hostPeer, connectionGeneration: 6 } } })).rejects.toMatchObject(fail('ACCESS_DENIED'));
  expect(port.read(host.control.address)).toBeUndefined();
  expect(rows(r.db, 'devices.trust')).toEqual([]);
  const deviceResult = await port.consume(forDevice, devSigned);
  const companyResult = await r.port.consume(host.control, coSigned);
  expect(await port.consume(forDevice, devSigned)).toEqual(deviceResult);
  expect(await r.port.consume(host.control, coSigned)).toEqual(companyResult);
  await expect(port.consume(forDevice, { ...devSigned, commandId: 'replay' })).rejects.toMatchObject(fail('ACCESS_DENIED'));
  await expect(r.port.consume(host.control, { ...coSigned, commandId: 'replay' })).rejects.toMatchObject(fail('WRITE_CONFLICT'));
  expect(rows(r.db, 'owner.decision')).toHaveLength(1);
}));

it('consumes a code once and rejects replaced or expired exchanges, including after a late disconnect', () => withRoots(async r => {
  const { device: { port }, hostPeer, executor, forDevice } = r;
  const code = port.issueCode();
  const subject = { ...hostPeer, connectionGeneration: 8 };
  const replacement = port.exchange(code, subject);
  expect(() => port.exchange(code, subject)).toThrow();
  port.disconnect(hostPeer.peer.address, r.captured.pairingId);
  const base = { protocolMajor: 1 as const, commandId: 'pair', target: executor.control.address,
    expectedVersion: 0, method: 'devices.pair' as const };
  async function attempt(s: TrustSubject, pairingId: string) {
    const wire = { ...base, params: { subject: s, pairingId } };
    const challenge = await port.issue(forDevice, { protocolMajor: 1, commandId: randomUUID(), method: 'owner.challenge',
      target: wire.target, params: trustChallengeRequest(wire) });
    return () => port.consume(forDevice, { ...wire, params: { ...wire.params, proof: signed(challenge, executor.keys.privateKey) } });
  }
  await expect((await attempt(hostPeer, r.captured.pairingId))()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await expect((await attempt(hostPeer, replacement.pairingId))()).rejects.toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
  const expires = await attempt(subject, replacement.pairingId);
  r.advance(60_000);
  await expect(expires()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(port.read(hostPeer.peer.address)).toBeUndefined();
  expect(readFileSync(join(executor.endpoint.instanceRoot, 'device-trust.jsonl'), 'utf8')).not.toContain(code);
}));
