import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  platformLayout,
  type CreateWorldRequest,
  type CreatedOrganization,
  type WorldAddress,
} from '@rawdesk/contracts/base';
import type { RevisionSummary } from '@rawdesk/contracts/organization';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { engineAt, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import {
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_OWNER_CONVERSATION_ID,
  BUILTIN_RAW_ROLE_ID,
  worldAddressFor,
} from '@rawdesk/organization/world';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const revisionsOf = (m: SystemMessagePage['messages'][number]) =>
  ((m.details as { revisions?: RevisionSummary[] } | undefined)?.revisions ?? []);
const engineEntry = new URL('../../target/src/main.js', import.meta.url);
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) {
    try {
      await cleanup.pop()!();
    } catch {
      // Best-effort cleanup for temp roots, sockets, and engine children.
    }
  }
});

async function bootEngine(
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
  previous: { world: WorldAddress; build: { buildId: string; artifactDigest: string }; engineLaunchId: string; writerEpoch: number }[] = [],
) {
  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({ RAWDESK_EXECUTION_LINK: '3g04-slice-' + launch }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
  });
  const started = once(child, 'message');
  child.send({
    instance,
    endpoint,
    launch,
    buildId: basename(root),
    previous,
    presets: '',
    build: { buildId: basename(root), artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

describe('Task-G04 real engine world creation to roster slice (slice-3g-04)', () => {
  it('replays world creation, applies an organization, enforces RAW invariants across restarts, and rejects legacy ceo over real engine IPC', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-slice-3g04-co-'));
    const instance = { deviceId: 'local', instanceId: basename(root) };
    const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
    const sockets = socketDirectory(endpoint);
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

    let engine: Awaited<ReturnType<typeof bootEngine>> | undefined;
    cleanup.push(async () => {
      await engine?.stop().catch(() => {});
      rmSync(sockets, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    });

    engine = await bootEngine(root, instance, endpoint, 'co-a');
    const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'create-empty',
      method: 'organization.create',
      target: instance,
      params: { workspace },
    };
    const world = worldAddressFor(createCmd, { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 });

    const created = await engine.client.command(createCmd);
    expect(created).toMatchObject({ status: 'applied', result: { world, version: 1 } });
    // Replay returns original receipt verbatim and does not fork a second world.
    expect(await engine.client.command(createCmd)).toEqual(created);

    const roster1 = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-r1', method: 'organization.read', target: instance, params: {},
    })) as { worlds: CreatedOrganization[] };
    expect(roster1.worlds).toHaveLength(1);
    const org1 = roster1.worlds[0]!;
    const createdOrg1 = (created as { result: CreatedOrganization }).result;
    expect(org1.structure?.orgs).toEqual([]);
    const createdBySubject = new Map(createdOrg1.structure!.objects.map(o => [`${o.subject.kind}:${o.subject.id}`, o]));
    for (const obj of org1.structure!.objects) {
      expect(createdBySubject.get(`${obj.subject.kind}:${obj.subject.id}`)).toEqual(obj);
    }
    const raw1 = org1.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(raw1.values.responsibility).toBe(BUILTIN_RAW_DEFAULT_RESPONSIBILITY);
    expect(raw1.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(org1.structure!.objects.some(o => o.subject.id === 'ceo')).toBe(false);

    // Apply company-like org via real engine IPC.
    const applyRes = await engine.client.command({
      protocolMajor: 1,
      commandId: 'apply-company',
      method: 'organization.apply',
      target: world,
      params: { requestId: 'slice-co', steps: companyLikeApplySteps({ includeRawLink: true }) },
    });
    expect(applyRes).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(world.worldId, 'slice-co');

    // Edit RAW responsibility & prompt, then check protection rules.
    const rawSubject = { kind: 'role' as const, id: BUILTIN_RAW_ROLE_ID };
    const respEdit = await engine.client.command({
      protocolMajor: 1, commandId: 'edit-resp', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: rawSubject, changes: { responsibility: 'Slice 校验修改后的 RAW 职责' } },
    });
    expect(respEdit).toMatchObject({ status: 'applied', result: { version: 2 } });

    const promptEdit = await engine.client.command({
      protocolMajor: 1, commandId: 'edit-prompt', method: 'organization.reviseSettings', target: world, expectedVersion: 2,
      params: { subject: rawSubject, settings: { prompt: 'Slice 校验修改后的默认提示词' } },
    });
    expect(promptEdit).toMatchObject({ status: 'applied', result: { version: 3 } });

    await expect(engine.client.command({
      protocolMajor: 1, commandId: 'arch-raw', method: 'organization.archive', target: world, expectedVersion: 3,
      params: { subject: rawSubject },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.subject' } });
    await expect(engine.client.command({
      protocolMajor: 1, commandId: 'upd-ceo', method: 'organization.update', target: world, expectedVersion: 0,
      params: { subject: { kind: 'role', id: 'ceo' }, changes: { displayName: 'Fake' } },
    })).rejects.toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.subject' } });
    await expect(engine.client.query({
      protocolMajor: 1, commandId: 'rev-ceo', method: 'revisions.read', target: world, params: { subject: { kind: 'role', id: 'ceo' }, version: 1 },
    })).rejects.toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.version' } });
    await expect(engine.client.command({
      protocolMajor: 1, commandId: 'mail-ceo', method: 'conversation.send', target: world,
      params: {
        messageId: 'msg-to-ceo',
        conversationId: 'owner/ceo',
        workspace,
        recipients: [{ ...world, roleId: 'ceo' }],
        body: 'ping legacy ceo',
      },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    await engine.stop();
    engine = undefined;

    // Reopen fresh Engine on the same DB/root and confirm RAW edits + org survived restart.
    engine = await bootEngine(root, instance, endpoint, 'co-b', [
      { world, build: { buildId: basename(root), artifactDigest: '1'.repeat(64) }, engineLaunchId: 'co-a', writerEpoch: 1 },
    ]);
    const roster2 = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-r2', method: 'organization.read', target: instance, params: {},
    })) as { worlds: CreatedOrganization[] };
    const raw2 = roster2.worlds[0]!.structure!.objects.find(o => o.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(raw2.version).toBe(3);
    expect(raw2.values.responsibility).toBe('Slice 校验修改后的 RAW 职责');
    expect(raw2.settings?.prompt).toBe('Slice 校验修改后的默认提示词');
    expect(roster2.worlds[0]!.structure?.orgs).toEqual([
      { id: ids.orgId, displayName: '测试组织', revision: 1, archived: false },
    ]);
    const rev3 = await engine.client.query({
      protocolMajor: 1, commandId: 'q-rev3', method: 'revisions.read', target: world, params: { subject: rawSubject, version: 3 },
    });
    expect(rev3).toMatchObject({ state: { subject: rawSubject, version: 3, settings: { prompt: 'Slice 校验修改后的默认提示词' } } });
    const notices = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-sys', method: 'system.messages', target: world, params: {},
    })) as SystemMessagePage;
    expect(notices.messages.some(m => revisionsOf(m).some(r => r.subject.id === BUILTIN_RAW_ROLE_ID && r.version === 3))).toBe(true);
  }, 20_000);

  it('creates an empty 0-node world, adds/archives a custom world-root role, deletes mail envelopes, and preserves roster & system notice alignment across restart', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'rd-slice-3g04-min-'));
    const root = join(temp, 'inst');
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'local', instanceId: basename(root) };
    const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
    const sockets = socketDirectory(endpoint);
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

    let engine: Awaited<ReturnType<typeof bootEngine>> | undefined;
    cleanup.push(async () => {
      await engine?.stop().catch(() => {});
      rmSync(sockets, { recursive: true, force: true });
      rmSync(temp, { recursive: true, force: true });
    });

    engine = await bootEngine(root, instance, endpoint, 'min-a');
    const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'create-min',
      method: 'organization.create',
      target: instance,
      params: { workspace },
    };
    const world = worldAddressFor(createCmd, { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 });
    const createdMinimal = await engine.client.command(createCmd);
    expect(createdMinimal).toMatchObject({ status: 'applied', result: { world, version: 1 } });

    const rosterInitial = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-min-1', method: 'organization.read', target: instance, params: {},
    })) as { worlds: CreatedOrganization[] };
    expect(rosterInitial.worlds[0]!.roles).toEqual([
      { address: { ...world, roleId: BUILTIN_RAW_ROLE_ID }, displayName: BUILTIN_RAW_DISPLAY_NAME },
    ]);
    const minRaw = rosterInitial.worlds[0]!.structure!.objects.find(o => o.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(minRaw.settings?.soul).toBeUndefined();
    expect(minRaw.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(rosterInitial.worlds[0]!.structure!.objects.some(o => o.subject.kind === 'node')).toBe(false);

    // Add and archive a custom world-root role, send/read a mail envelope, then stop and delete mail transport rows.
    const createCustom = await engine.client.command({
      protocolMajor: 1, commandId: 'add-custom', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'observer', displayName: '观察员', executionScope: { scope: 'world', worldId: world.worldId } },
    });
    expect(createCustom).toMatchObject({ status: 'applied', result: { kind: 'role', id: 'observer', version: 1 } });

    const archiveCustom = await engine.client.command({
      protocolMajor: 1, commandId: 'arch-custom', method: 'organization.archive', target: world, expectedVersion: 1,
      params: { subject: { kind: 'role', id: 'observer' } },
    });
    expect(archiveCustom).toMatchObject({ status: 'applied', result: { subject: { kind: 'role', id: 'observer' }, version: 2 } });

    await engine.client.command({
      protocolMajor: 1, commandId: 'send-org-mail', method: 'conversation.send', target: world,
      params: {
        messageId: 'msg-org-done',
        conversationId: BUILTIN_RAW_OWNER_CONVERSATION_ID,
        workspace,
        recipients: [{ ...world, roleId: BUILTIN_RAW_ROLE_ID }],
        body: '组织变更信封',
      },
    });
    await engine.stop();
    engine = undefined;

    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    const db = new DatabaseSync(dbPath);
    let archiveInboxRow: { commit_sequence: number; value_json: string } | undefined;
    try {
      db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery', 'conversations.roundDelivery')");
      archiveInboxRow = db
        .prepare("SELECT commit_sequence, value_json FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence=?")
        .get(archiveCustom.commitSequence!) as { commit_sequence: number; value_json: string } | undefined;
    } finally {
      db.close();
    }
    expect(archiveInboxRow).toBeDefined();
    expect(JSON.parse(archiveInboxRow!.value_json)).toMatchObject({
      scope: 'world',
      visibility: 'world',
      kind: 'organization.changed',
    });

    engine = await bootEngine(root, instance, endpoint, 'min-b', [
      { world, build: { buildId: basename(root), artifactDigest: '1'.repeat(64) }, engineLaunchId: 'min-a', writerEpoch: 1 },
    ]);
    const rosterAfter = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-min-after', method: 'organization.read', target: instance, params: {},
    })) as { worlds: CreatedOrganization[] };
    expect(rosterAfter.worlds[0]!.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);
    const archivedRole = rosterAfter.worlds[0]!.structure!.objects.find(o => o.subject.id === 'observer')!;
    expect(archivedRole.archived).toBe(true);
    expect(archivedRole.version).toBe(2);

    const sysAfter = (await engine.client.query({
      protocolMajor: 1, commandId: 'q-min-sys', method: 'system.messages', target: world, params: {},
    })) as SystemMessagePage;
    expect(
      sysAfter.messages.some(m => m.kind === 'organization.changed' && revisionsOf(m).some(r => r.subject.id === 'observer' && r.version === 2)),
    ).toBe(true);
  }, 20_000);
});
