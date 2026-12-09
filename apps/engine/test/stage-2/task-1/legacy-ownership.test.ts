import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { platformLayout, type CreateWorldRequest, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as owner } from '@rawdesk/contracts/owner/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { mailHandlers } from '../../../src/server.js';

it('rejects foreign and retired ownership without writes and accepts world, node and default seat requests', async () => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-ownership-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const create: CreateWorldRequest = { method: 'organization.create', protocolMajor: 1,
    commandId: 'create', target: instance, params: { workspace } };
  const world = worldAddressFor(create, caller);
  const role = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const applyRequestId = 'legacy-ownership-org';
  const defaultBusinessId = companyLikeIds(world.worldId, applyRequestId).nodeId;
  const path = platformLayout().worldDatabase(root, world.worldId);
  const presets = '';
  mkdirSync(dirname(path), { recursive: true });
  const db = openWorldDatabase({ path, world });
  try {
    const writer = worldTransactions(db, world);
    const mail = mailHandlers(undefined, world);
    expect(execute(writer, create, caller, mail(create.method)).status).toBe('applied');
    expect(execute(writer, {
      method: 'organization.apply', protocolMajor: 1, commandId: 'apply', target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, caller, mail('organization.apply')).status).toBe('applied');
    const unused = () => { throw new Error('Unexpected assignment service call'); };
    const dispatch = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered: unused } });
    const state = db.prepare(`SELECT commit_sequence, (SELECT count(*) FROM current_rows) AS rows,
      (SELECT count(*) FROM command_receipts) AS receipts, (SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM outbox) AS outbox FROM world_state`);
    const before = state.get();
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const launch = randomUUID();
    const child = fork(new URL('../../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId], {
      cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root, USERPROFILE: root, PATH: process.env.PATH,
        TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir() },
    });
    const exited = once(child, 'exit');
    try {
      const ready = Promise.race([once(child, 'message').then(([registration]) => registration),
        exited.then(() => { throw new Error('Engine exited before registration'); })]);
      child.send({ instance, endpoint, launch, presets, previous: [], buildId: basename(root),
        build: { buildId: 'test', artifactDigest: '1'.repeat(64) } });
      await expect(ready).resolves.toEqual({ ...instance, engineLaunchId: launch });
      const client = engineAt(endpoint, launch);
      const letter = { messageId: 'letter', conversationId: 'desk', recipients: [role], body: 'hello' };
      const offer = { messageId: 'offer', conversationId: 'assignment', body: 'draft', workspace };
      const request = (method: string, params: Record<string, unknown>): WireCommandEnvelope => ({ method, protocolMajor: 1,
        commandId: randomUUID(), target: method === 'assignments.dispatch' ? role : world, params });

      const foreign = { scope: 'node', worldId: 'other-world', scopeId: 'other-business' };
      for (const [cmd, handler, validate] of [
        [request('conversation.send', { ...letter, workspace, ...foreign }), mail('conversation.send'), base()],
        [request('assignments.dispatch', { ...offer, ...foreign }), dispatch['assignments.dispatch'], work()],
      ] as const) {
        expect(validate(cmd)).toBe(true);
        const error = { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId };
        expect(execute(writer, cmd, caller, handler)).toMatchObject({ status: 'failed', error });
        await expect(client.command(cmd)).rejects.toMatchObject({ error });
      }
      for (const [method, validate] of [['budget.read', round()], ['inbox.list', owner()]] as const) {
        const cmd = request(method, foreign);
        expect(validate(cmd)).toBe(true);
        await expect(client.query(cmd)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId } });
      }
      for (const retired of [{ businessId: defaultBusinessId }, { scope: 'business', worldId: world.worldId, businessId: defaultBusinessId }]) {
        for (const [cmd, handler, validate] of [
          [request('conversation.send', { ...letter, workspace, ...retired }), mail('conversation.send'), base()],
          [request('assignments.dispatch', { ...offer, ...retired }), dispatch['assignments.dispatch'], work()],
        ] as const) {
          expect(validate(cmd)).toBe(false);
          if ('scope' in retired) {
            expect(execute(writer, cmd, caller, handler)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId } });
          }
          await expect(client.command(cmd)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId } });
        }
        for (const [method, validate] of [['budget.read', round()], ['inbox.list', owner()]] as const) {
          const cmd = request(method, retired);
          expect(validate(cmd)).toBe(false);
          await expect(client.query(cmd)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId } });
        }
      }
      expect(state.get()).toEqual(before);
      const worldScope = { scope: 'world', worldId: world.worldId };
      for (const cmd of [request('conversation.send', { ...letter, ...worldScope }),
        request('assignments.dispatch', { ...offer, ...worldScope })]) {
        await expect(client.command({ ...cmd, expectedVersion: 10 })).rejects.toMatchObject({
          error: { code: 'WRITE_CONFLICT', correlationId: cmd.commandId, location: 'expectedVersion' },
        });
      }
      for (const fields of [{ scope: 'world', worldId: world.worldId }, { scope: 'node', worldId: world.worldId, scopeId: defaultBusinessId }] as const) {
        const send = request('conversation.send', { ...letter, messageId: randomUUID(), workspace, ...fields });
        const assign = request('assignments.dispatch', { ...offer, messageId: randomUUID(), ...fields });
        expect(base()(send)).toBe(true);
        expect(work()(assign)).toBe(true);
        await expect(client.command(send)).resolves.toMatchObject({ status: 'received' });
        await expect(client.command(assign)).resolves.toMatchObject({ status: 'applied', result: { assignment: fields } });
        const budget = await client.query(request('budget.read', fields));
        if (fields.scope === 'world') expect(budget).not.toHaveProperty('node');
        else expect(budget).toHaveProperty('node');
        await expect(client.query(request('inbox.list', fields))).resolves.toMatchObject({ items: expect.any(Array) });
      }
      expect(execute(writer, request('conversation.send', { ...letter, workspace }), caller, mail('conversation.send')).status).toBe('received');
      expect(execute(writer, request('assignments.dispatch', offer), caller, dispatch['assignments.dispatch']).status).toBe('applied');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  } finally {
    db.close();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
