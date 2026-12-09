import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type CreateWorldRequest,
  type CreatedOrganization,
  type WireCommandEnvelope,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { operations as baseOperations } from '@rawdesk/contracts/base/operations';
import { getValidator as getBaseValidator } from '@rawdesk/contracts/base/validate';
import { connectLocal, listenLocal, localFailure } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { callCli, createSessionTools } from '../../../src/mcp/server.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { publicGroups, validateEngineRequest } from '../../../src/runtime/operation-groups.js';
import { cliMethods, cliWire, groups, worldSessions } from '../../../src/runtime/readers.js';
import { readRoster } from '../../../src/runtime/world-runtime.js';
import { readWorldView } from '../../../src/runtime/world-views.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup of temp roots, sockets, and DBs.
    }
  }
});

function cliChildEnvironment(tempHome: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: tempHome,
    XDG_DATA_HOME: tempHome,
    USERPROFILE: tempHome,
    LOCALAPPDATA: tempHome,
    APPDATA: tempHome,
    ...extra,
  };
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'] as const) {
    const value = process.env[key];
    if (value !== undefined) childEnv[key] = value;
  }
  return childEnv;
}

async function runCliProcess(
  args: string[],
  tempHome: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!existsSync(cliEntry)) {
    throw new Error(`Missing built CLI entry ${cliEntry}. Run pnpm build first.`);
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env: cliChildEnvironment(tempHome, env),
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

describe('Task-org1 public CLI & desktop local-socket IPC proofs (#20 & #22)', () => {
  it('verifies Session CLI, Owner CLI, and Desktop local IPC against real engine validation, schemas, and DB writes', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'rdo1-'));
    cleanups.push(() => rmSync(tempHome, { recursive: true, force: true }));
    const instance = { deviceId: 'mac-cli', instanceId: 'i' };
    const launch = 'eng-1';
    const endpoint = { instanceId: instance.instanceId, instanceRoot: platformLayout().instanceRoot(tempHome, instance.instanceId, tempHome) };
    mkdirSync(endpoint.instanceRoot, { recursive: true });
    writeFileSync(join(endpoint.instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

    const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
    const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office-cli', relativePath: '.' };
    const nodeRoot: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'node-cli', relativePath: '.' };
    const roleRoot: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'node-cli', relativePath: 'seat' };

    const createReq: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'cli-create',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    };
    const world = worldAddressFor(createReq, owner);
    const db = openWorldDatabase({ path: ':memory:', world });
    cleanups.push(() => db.close());
    const writer = worldTransactions(db, world, checkSessionWrite);
    const mail = mailHandlers(undefined, world, endpoint.instanceRoot);
    const mutations = { ...worldMutations(db, mail, c => c.principal === 'owner'), ...accountHandlers({}) };
    expect(execute(writer, createReq, owner, mail('organization.create')).status).toBe('applied');
    const applyRequestId = 'cli-company-like';
    expect(execute(writer, {
      protocolMajor: 1,
      commandId: 'cli-apply',
      method: 'organization.apply',
      target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, owner, mail('organization.apply')).status).toBe('applied');

    const ids = companyLikeIds(world.worldId, applyRequestId);
    const businessNodeId = ids.nodeId;
    const leaderId = ids.leadId;
    const rawAddr = { ...world, roleId: BUILTIN_RAW_ROLE_ID };

    // Set node roots and role defaultRoot before CLI tests.
    expect(
      execute(
        writer,
        {
          protocolMajor: 1,
          commandId: 'init-node-roots',
          method: 'organization.update',
          target: world,
          expectedVersion: 1,
          params: {
            subject: { kind: 'node', id: businessNodeId },
            changes: { roots: { preferredRoot: nodeRoot, roots: [{ kind: 'folder', workspace: nodeRoot }] } },
          },
        },
        owner,
        mail('organization.update'),
      ).status,
    ).toBe('applied');
    expect(
      execute(
        writer,
        {
          protocolMajor: 1,
          commandId: 'init-role-root',
          method: 'organization.update',
          target: world,
          expectedVersion: 1,
          params: {
            subject: { kind: 'role', id: leaderId },
            changes: { defaultRoot: roleRoot },
          },
        },
        owner,
        mail('organization.update'),
      ).status,
    ).toBe('applied');

    // Issue RAW session token so Session CLI can call session.command over local socket.
    const rawToken = issueSessionToken({
      role: rawAddr,
      execution: instance,
      sessionId: 'sess-raw-cli',
      occupancyGeneration: 1,
      scope: 'world',
      worldId: world.worldId,
      tree: { treeId: 'tree-raw', launchId: 'launch-raw', treeGeneration: 1 },
    });
    writer.commit({ ...createReq, commandId: 'seed-cli-token' }, owner, tx => {
      tx.apply(rawToken.changes);
      return { commandId: 'seed-cli-token', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    const stmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
    const reader = {
      world,
      readRow(ref: { domain: string; id: string }) {
        const row = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
        return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
      },
    };
    const sessions = worldSessions(db);
    type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const sessionHandlers = new Map<string, Handler>(
      Object.entries(mutations).map(([method, h]) => [method, async (wire, c) => execute(writer, wire, c, h)]),
    );
    for (const method of ['revisions.list', 'revisions.read']) {
      sessionHandlers.set(method, async (request, c) => readWorldView(db, reader, { request, caller: c, trustedOwner: false }));
    }
    const cliTools = createSessionTools(groups, sessionHandlers);

    const catalog = new Map<string, { kind: 'command' | 'query' | 'subscription'; validate: (req: unknown) => boolean }>();
    const allGroups = [
      { operations: baseOperations, validate: getBaseValidator() },
      { operations: cliMethods, validate: cliWire },
      ...publicGroups.map(group => ({ operations: group.operations, validate: group.getValidator() })),
    ];
    for (const group of allGroups) {
      for (const [method, { kind }] of Object.entries(group.operations)) {
        catalog.set(method, { kind, validate: group.validate });
      }
    }

    const snapReader = snapshotReader(db);
    const engineListener = await listenLocal(endpoint, launch, async function* ({ kind, request }, source) {
      const id = typeof request.commandId === 'string' && request.commandId.length > 0 ? request.commandId : randomUUID();
      const op = catalog.get(request.method);
      validateEngineRequest(kind, request, op, id);
      const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
      if (request.method === 'session.command') {
        yield await callCli(
          cliTools,
          sessions,
          String(request.params.secret),
          source,
          instance,
          request.params.command as WireCommandEnvelope,
        );
        return;
      }
      if (request.method === 'organization.read') {
        const roster = await readRoster(world, { read: async query => snapReader(query ?? {}) });
        yield { worlds: roster ? [roster] : [] };
        return;
      }
      if (op.kind === 'command') {
        const handler = mutations[request.method as keyof typeof mutations];
        if (!handler) throw localFailure('PROTOCOL_UNSUPPORTED', id);
        yield execute(writer, request, caller, handler as never);
        return;
      }
      yield readWorldView(db, reader, { request, caller, trustedOwner: true });
    });
    cleanups.push(() => engineListener.close());
    const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
      yield { ...instance, engineLaunchId: launch };
    });
    cleanups.push(() => supervisorListener.close());

    // 1. Session CLI rejects role rules & retired businessRules with INVALID_ARGUMENT + zero DB writes.
    const seqBeforeSessionCli = watermark(db);
    for (const badField of ['rules', 'businessRules'] as const) {
      for (const badSettings of [{ [badField]: '禁止' }, { prompt: '合法', [badField]: '禁止' }]) {
        const sessionCliErr = await runCliProcess(
          [
            'organization',
            'revise-settings',
            '--instance=' + instance.instanceId,
            '--target=' + JSON.stringify(world),
            '--expected-version=2',
            '--params=' + JSON.stringify({ subject: { kind: 'role', id: leaderId }, settings: badSettings }),
          ],
          tempHome,
          {
            RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot,
            RAWDESK_SESSION_TOKEN: rawToken.secret,
            RAWDESK_ROLE: JSON.stringify(rawAddr),
          },
        );
        expect(sessionCliErr.code).not.toBe(0);
        expect(sessionCliErr.stderr + sessionCliErr.stdout).toContain('INVALID_ARGUMENT');
        expect(sessionCliErr.stderr + sessionCliErr.stdout).toContain(`/params/settings/${badField}`);
      }
    }
    expect(watermark(db)).toBe(seqBeforeSessionCli);

    // 2. Owner CLI rejects role rules & retired businessRules with INVALID_ARGUMENT and zero DB writes.
    const ownerCliErr = await runCliProcess(
      [
        'organization',
        'revise-settings',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(world),
        '--expected-version=2',
        '--params=' + JSON.stringify({ subject: { kind: 'role', id: leaderId }, settings: { rules: '禁止' } }),
      ],
      tempHome,
      {
        RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot,
      },
    );
    expect(ownerCliErr.code).not.toBe(0);
    expect(ownerCliErr.stderr + ownerCliErr.stdout).toContain('INVALID_ARGUMENT');
    expect(watermark(db)).toBe(seqBeforeSessionCli);

    // 3. Owner CLI sets node rules and clears defaultRoot -> roots -> office with null, then organization read omits workspace cleanly.
    const ownerNodeRule = await runCliProcess(
      [
        'organization',
        'revise-settings',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(world),
        '--expected-version=2',
        '--params=' + JSON.stringify({ subject: { kind: 'node', id: businessNodeId }, settings: { rules: 'CLI写入的节点规则' } }),
      ],
      tempHome,
      { RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot },
    );
    expect(ownerNodeRule.code, ownerNodeRule.stderr).toBe(0);
    expect(JSON.parse(ownerNodeRule.stdout)).toMatchObject({ status: 'applied', result: { version: 3 } });

    const ownerClearRole = await runCliProcess(
      [
        'organization',
        'update',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(world),
        '--expected-version=2',
        '--params=' + JSON.stringify({ subject: { kind: 'role', id: leaderId }, changes: { defaultRoot: null } }),
      ],
      tempHome,
      { RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot },
    );
    expect(ownerClearRole.code, ownerClearRole.stderr).toBe(0);
    expect(JSON.parse(ownerClearRole.stdout)).toMatchObject({ status: 'applied', result: { version: 3 } });

    const ownerClearNode = await runCliProcess(
      [
        'organization',
        'update',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(world),
        '--expected-version=3',
        '--params=' + JSON.stringify({ subject: { kind: 'node', id: businessNodeId }, changes: { roots: null } }),
      ],
      tempHome,
      { RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot },
    );
    expect(ownerClearNode.code, ownerClearNode.stderr).toBe(0);
    expect(JSON.parse(ownerClearNode.stdout)).toMatchObject({ status: 'applied', result: { version: 4 } });

    const ownerClearOffice = await runCliProcess(
      [
        'organization',
        'update',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(world),
        '--expected-version=1',
        '--params=' + JSON.stringify({ subject: { kind: 'world', id: world.worldId }, changes: { office: null } }),
      ],
      tempHome,
      { RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot },
    );
    expect(ownerClearOffice.code, ownerClearOffice.stderr).toBe(0);
    expect(JSON.parse(ownerClearOffice.stdout)).toMatchObject({ status: 'applied', result: { version: 2 } });

    const ownerRead = await runCliProcess(
      [
        'organization',
        'read',
        '--instance=' + instance.instanceId,
        '--target=' + JSON.stringify(instance),
        '--params={}',
      ],
      tempHome,
      { RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot },
    );
    expect(ownerRead.code, ownerRead.stderr).toBe(0);
    const snapshot = JSON.parse(ownerRead.stdout) as { worlds: CreatedOrganization[] };
    expect(snapshot.worlds).toHaveLength(1);
    expect(snapshot.worlds[0]!.version).toBe(2);
    expect('workspace' in snapshot.worlds[0]!).toBe(false);

    // 4. Desktop-equivalent local socket IPC calls: restore all 3 layers then clear defaultRoot -> roots -> office via desktop.command + organization.read.
    const desktop = await connectLocal(endpoint);
    const sendDesktopCommand = desktop.command as unknown as (request: WireCommandEnvelope) => Promise<Record<string, unknown>>;
    const desktopRestore = async (subject: { kind: 'world' | 'node' | 'role'; id: string }, expectedVersion: number, restoreVersion: number, commandId: string) =>
      sendDesktopCommand({
        protocolMajor: 1,
        commandId,
        method: 'organization.update',
        target: world,
        expectedVersion,
        params: { subject, restoreVersion },
      });
    expect(await desktopRestore({ kind: 'world', id: world.worldId }, 2, 1, 'desk-restore-office')).toMatchObject({
      status: 'applied',
      result: { version: 3, restoredFrom: 1 },
    });
    expect(await desktopRestore({ kind: 'node', id: businessNodeId }, 4, 2, 'desk-restore-roots')).toMatchObject({
      status: 'applied',
      result: { version: 5, restoredFrom: 2 },
    });
    expect(await desktopRestore({ kind: 'role', id: leaderId }, 3, 2, 'desk-restore-defaultRoot')).toMatchObject({
      status: 'applied',
      result: { version: 4, restoredFrom: 2 },
    });

    const clearDefaultRootReq: WireCommandEnvelope = {
      protocolMajor: 1,
      commandId: 'desk-clear-defaultRoot',
      method: 'organization.update',
      target: world,
      expectedVersion: 4,
      params: { subject: { kind: 'role', id: leaderId }, changes: { defaultRoot: null } },
    };
    const clearRootsReq: WireCommandEnvelope = {
      protocolMajor: 1,
      commandId: 'desk-clear-roots',
      method: 'organization.update',
      target: world,
      expectedVersion: 5,
      params: { subject: { kind: 'node', id: businessNodeId }, changes: { roots: null } },
    };
    const clearOfficeReq: WireCommandEnvelope = {
      protocolMajor: 1,
      commandId: 'desk-clear-office',
      method: 'organization.update',
      target: world,
      expectedVersion: 3,
      params: { subject: { kind: 'world', id: world.worldId }, changes: { office: null } },
    };
    const clearDefaultRootReceipt = await sendDesktopCommand(clearDefaultRootReq);
    const clearRootsReceipt = await sendDesktopCommand(clearRootsReq);
    const clearOfficeReceipt = await sendDesktopCommand(clearOfficeReq);
    expect(clearDefaultRootReceipt).toMatchObject({ status: 'applied', commandId: 'desk-clear-defaultRoot', result: { version: 5, changedFields: ['defaultRoot'] } });
    expect(clearRootsReceipt).toMatchObject({ status: 'applied', commandId: 'desk-clear-roots', result: { version: 6, changedFields: ['roots'] } });
    expect(clearOfficeReceipt).toMatchObject({ status: 'applied', commandId: 'desk-clear-office', result: { version: 4, changedFields: ['office'] } });

    const desktopRead = (await desktop.query({
      protocolMajor: 1,
      commandId: 'desk-read-after-clear',
      method: 'organization.read',
      target: instance,
      params: {},
    })) as { worlds: CreatedOrganization[] };
    expect(desktopRead.worlds).toHaveLength(1);
    expect(desktopRead.worlds[0]!.version).toBe(4);
    expect('workspace' in desktopRead.worlds[0]!).toBe(false);
  });
});
