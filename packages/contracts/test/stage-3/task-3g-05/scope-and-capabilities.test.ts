import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const engineRequire = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));
const { createBudgetPort } = engineRequire('@rawdesk/command-runtime/admit-round') as {
  createBudgetPort: () => {
    reserve: (tx: unknown, input: unknown) => { admitted: boolean; permit: { permitId: string; consumptionId: string; binding: Record<string, unknown> }; changes: { rows: unknown[] } };
    consumePermit: (tx: unknown, permit: unknown) => { rows: unknown[] };
    settle: (tx: unknown, consumptionId: string, terminal: unknown) => { rows: unknown[] };
  };
};
const { execute } = engineRequire('@rawdesk/command-runtime/execute') as {
  execute: (writer: unknown, command: unknown, caller: unknown, handler: unknown) => { status: string; result?: Record<string, unknown>; error?: Record<string, unknown> };
};
const { admitWorkRound, assignmentHandlers } = engineRequire('@rawdesk/command-runtime/assignment-commands') as {
  admitWorkRound: (tx: unknown, budget: unknown, target: unknown, input: unknown) => unknown;
  assignmentHandlers: (services: unknown) => Record<string, unknown>;
};
const { accountHandlers } = engineRequire('@rawdesk/command-runtime/account-commands') as {
  accountHandlers: (ports: unknown) => Record<string, unknown>;
};
const { organizationHandlers } = engineRequire('@rawdesk/command-runtime/organization-commands') as {
  organizationHandlers: (preset: unknown) => Record<string, unknown>;
};
const { executeSetGrant, issueOwnerChallenge } = engineRequire('@rawdesk/command-runtime/owner-authorize') as {
  issueOwnerChallenge: (writer: unknown, command: unknown, caller: unknown, control: unknown, now?: () => number) => { status: string; result?: Record<string, unknown> };
  executeSetGrant: (writer: unknown, command: unknown, caller: unknown, control: unknown, now?: () => number) => { status: string; result?: Record<string, unknown>; error?: Record<string, unknown> };
};
const { executeAccountingLimit } = engineRequire('@rawdesk/command-runtime/pricing-ports') as {
  executeAccountingLimit: (writer: unknown, command: unknown, caller: unknown, control: unknown, budget: unknown, units: unknown) => { status: string; result?: Record<string, unknown>; error?: Record<string, unknown> };
};
const { ledgerId, readLedger } = engineRequire('@rawdesk/budget/limits') as {
  ledgerId: (scope: Record<string, unknown>) => string;
  readLedger: (tx: unknown, scope: Record<string, unknown>) => { value: Record<string, unknown> };
};
const { assignOccupant } = engineRequire('@rawdesk/occupancy/attempt') as {
  assignOccupant: (tx: unknown, role: unknown, settings: Record<string, unknown>, version: number) => { rows: unknown[] };
};
const { registerAccount } = engineRequire('@rawdesk/occupancy/accounts') as {
  registerAccount: (tx: unknown, reg: Record<string, unknown>) => { result: { accountRef: string }; changes: { rows: unknown[] } };
};
const { worldAddressFor } = engineRequire('@rawdesk/organization/preset') as {
  worldAddressFor: (req: unknown, caller: unknown) => { deviceId: string; instanceId: string; worldId: string };
};
const { parseWorldPreset, readNodeScopeCapabilities, canCarryCredentialGrant } = engineRequire('@rawdesk/organization/world-preset') as {
  parseWorldPreset: (raw: unknown) => Record<string, unknown>;
  readNodeScopeCapabilities: (tx: unknown, nodeId: string) => { canCarryBudget: boolean; canCarryCredential: boolean; canCarryExecutionScope: boolean } | undefined;
  canCarryCredentialGrant: (installed: unknown, target: { kind: 'world' } | { kind: 'node'; presetId: string; nodeKind: string }) => boolean;
};
const { grantRef, grantTargetId } = engineRequire('@rawdesk/privacy/grant') as {
  grantRef: (scope: Record<string, unknown>) => { domain: string; id: string };
  grantTargetId: (scope: Record<string, unknown>) => string;
};
const { openWorldDatabase } = engineRequire('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase: (opts: { path: string; world: unknown }) => {
    prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>>; get: (...args: unknown[]) => Record<string, unknown> | undefined };
    close: () => void;
  };
};
const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
  worldTransactions: (db: unknown, world: unknown) => {
    commit: (cmd: unknown, caller: unknown, fn: (tx: { apply: (c: unknown) => void; commitSequence: number; readRow: (ref: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined }) => unknown) => { error?: unknown };
  };
};
const { canCarryScopeCredentials } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/peer-grants.js')) as {
  canCarryScopeCredentials: (tx: unknown, scope: Record<string, unknown>) => boolean;
};
const { mailHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/mail-routes.js')) as {
  mailHandlers: (presets: string, world: unknown) => (method: string) => unknown;
};
const { triggerHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/triggers.js')) as {
  triggerHandlers: (now: () => number) => Record<string, unknown>;
};

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'test' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.isFile() && /\.(?:ts|tsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

it('verifies generated TS/Rust Worker has provenance without parent and zero legacy schema or view markers remain', () => {
  const workTs = readFileSync(join(repoRoot, 'packages/contracts/generated/work/types.ts'), 'utf8');
  const workRs = readFileSync(join(repoRoot, 'packages/contracts/generated/work/types.rs'), 'utf8');
  const tsWorker = workTs.match(/export type Worker = \{([^}]*)\}/)?.[1] ?? '';
  const rsWorker = workRs.match(/pub struct Worker \{([^}]*)\}/)?.[1] ?? '';
  for (const field of ['initiatorRole', 'commandId', 'scope', 'worldId', 'scopeId']) expect(tsWorker).toContain(field);
  expect(tsWorker).not.toContain('parent');
  for (const field of ['initiator_role', 'command_id', 'scope', 'world_id', 'scope_id']) expect(rsWorker).toContain(field);
  expect(rsWorker).not.toContain('parent');

  const schemaDir = join(repoRoot, 'packages/contracts/schema');
  for (const file of readdirSync(schemaDir).filter(name => name.endsWith('.json'))) {
    const content = readFileSync(join(schemaDir, file), 'utf8');
    expect(content, file).not.toMatch(/"x-legacy"|"legacyFields"/);
  }

  const srcRoots = ['packages', 'apps'].filter(sub => existsSync(join(repoRoot, sub)));
  const srcFiles = srcRoots.flatMap(sub => walkTsFiles(join(repoRoot, sub)));
  const legacyBusinessInference: string[] = [];
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    expect(text, file).not.toMatch(/<'legacy'>|<'wire'>|x-legacy|legacyFields|domain:\s*['"]organization\.node['"]/);
    for (const line of text.split('\n')) {
      if (/\bbusinessId\b/.test(line) && !/(?:===|!==)\s*undefined|\bbusinessId\?:\s*unknown|\?\.\s*businessId/.test(line)) {
        // Explicit negative check strings inside review/settings-review JSON property lookups are allowed.
        if (!line.includes('action.businessId') && !line.includes('in action') && !line.includes('in params') && !line.includes('in scope')) {
          legacyBusinessInference.push(`${file}: ${line.trim()}`);
        }
      }
    }
  }
  expect(legacyBusinessInference).toEqual([]);
});

it.each([
  { label: 'dual', budget: true, cred: true, worldRoot: 'world' as const, nodeKind: 'unit' },
  { label: 'budgetOnly', budget: true, cred: false, worldRoot: undefined, nodeKind: 'unit' },
  { label: 'credentialOnly', budget: false, cred: true, worldRoot: 'world' as const, nodeKind: 'unit' },
  { label: 'neither', budget: false, cred: false, worldRoot: undefined, nodeKind: 'unit' },
  { label: 'worldRootOmittedVsWorld', budget: true, cred: true, worldRoot: undefined, nodeKind: 'unit' },
])('enforces all five template capability cells for $label with accurate ledgers, versions and zero-write refusals', ctx => {
  const source = { deviceId: 'mac', instanceId: 'g05-cap' };
  const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: source.deviceId, rootId: 'ws', relativePath: '.' };
  const preset = parseWorldPreset({
    id: 'matrix-' + ctx.label,
    version: 1,
    nodeKinds: ['unit'],
    budgetNodeKinds: ctx.budget ? ['unit'] : [],
    credentialNodeKinds: ctx.cred ? ['unit'] : [],
    ...(ctx.worldRoot && { credentialRoot: ctx.worldRoot }),
    nodes: [],
    roles: [{ key: 'worker', displayName: 'Worker', responsibility: 'do work', executionScope: { kind: 'world' } }],
    relations: [],
  });
  const createWorldCmd = {
    protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: source,
    params: { presetId: String(preset.id), workspace },
  };
  const actualWorld = worldAddressFor(createWorldCmd, caller);
  const actualWorldId = actualWorld.worldId;
  const db = openWorldDatabase({ path: ':memory:', world: actualWorld });
  const writer = worldTransactions(db, actualWorld);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: source, controlId: 'ctrl-1', publicKey };
  const orgHandlers = organizationHandlers(preset);
  const units = () => ({ worldCurrency: 'USD', creditsCurrency: 'CREDIT' });
  const budget = createBudgetPort();

  try {
    expect(execute(writer, createWorldCmd, caller, orgHandlers['organization.create']).status).toBe('applied');
    const nodeScope = { scope: 'node' as const, worldId: actualWorldId, scopeId: 'u1' };
    const createNode = execute(writer, {
      protocolMajor: 1, commandId: 'create-node', method: 'organization.create', target: actualWorld, expectedVersion: 0,
      params: { kind: 'node', id: 'u1', nodeKind: ctx.nodeKind, displayName: 'Unit1', executionScope: nodeScope },
    }, caller, orgHandlers['organization.create']);
    if (!ctx.budget && !ctx.cred) {
      expect(createNode).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'create-node-world', method: 'organization.create', target: actualWorld, expectedVersion: 0,
        params: { kind: 'node', id: 'u1', nodeKind: ctx.nodeKind, displayName: 'Unit1', executionScope: { scope: 'world', worldId: actualWorldId } },
      }, caller, orgHandlers['organization.create']).status).toBe('applied');
    } else {
      expect(createNode.status).toBe('applied');
    }

    // Create role in u1: allowed iff nodeKind carries at least budget or cred.
    const roleId = 'r1';
    const roleAddr = { ...actualWorld, roleId };
    const createRole = execute(writer, {
      protocolMajor: 1, commandId: 'create-role', method: 'organization.create', target: actualWorld, expectedVersion: 0,
      params: { kind: 'role', id: roleId, displayName: 'R1', executionScope: nodeScope },
    }, caller, orgHandlers['organization.create']);
    if (!ctx.budget && !ctx.cred) {
      expect(createRole).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
    } else {
      expect(createRole.status).toBe('applied');
    }

    // Check capability reader directly inside tx.
    writer.commit({ protocolMajor: 1, method: 'test.cap', commandId: 'cap-1', target: actualWorld, params: {} }, caller, tx => {
      const caps = readNodeScopeCapabilities(tx, 'u1')!;
      expect(caps).toMatchObject({ canCarryBudget: ctx.budget, canCarryCredential: ctx.cred, canCarryExecutionScope: ctx.budget || ctx.cred });
      expect(canCarryCredentialGrant((tx.readRow({ domain: 'organization.world', id: actualWorldId })!.value.installedPresets as unknown[]), { kind: 'world' }))
        .toBe(ctx.worldRoot === 'world');
      expect(canCarryScopeCredentials(tx, nodeScope)).toBe(ctx.cred);
      return { status: 'applied', commandId: 'cap-1', commitSequence: tx.commitSequence, result: {} };
    });

    // 1. World-root credential grant check (credentialRoot = 'world' vs 'node')
    const worldGrant = { scope: 'world' as const, worldId: actualWorldId, execution: source, credentialRef: 'api/world', granted: true };
    const worldTarget = grantTargetId(worldGrant);
    const wGrantCmd = {
      protocolMajor: 1, commandId: 'w-grant', method: 'privacy.setGrant' as const, target: actualWorld, expectedVersion: 0,
      params: { grant: worldGrant, proof: {} as Record<string, unknown> },
    };
    const wChallenge = issueOwnerChallenge(writer, {
      protocolMajor: 1, commandId: 'w-ch', method: 'owner.challenge', target: actualWorld,
      params: { operation: 'privacy.setGrant', targetId: worldTarget, targetVersion: 0,
        operationDigest: createHash('sha256').update(canonicalJson({ method: 'privacy.setGrant', target: actualWorld, expectedVersion: 0, params: { grant: worldGrant } })).digest('hex') },
    }, caller, control, () => 1_000).result!;
    wGrantCmd.params.proof = { challenge: wChallenge, signature: sign('sha256', Buffer.from(canonicalJson(wChallenge)), privateKey).toString('base64') };
    const wGrantRes = executeSetGrant(writer, wGrantCmd, caller, control, () => 1_100);
    if (ctx.worldRoot === 'world') {
      expect(wGrantRes).toMatchObject({ status: 'applied', result: { version: 1 } });
    } else {
      expect(wGrantRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'grant.scope' } });
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain IN ('privacy.grant','owner.decision')").get()?.n).toBe(0);
    }

    // 2. Node credential grant check
    const nodeGrant = { ...nodeScope, execution: source, credentialRef: 'api/node', granted: true };
    const nodeTarget = grantTargetId(nodeGrant);
    const nCh = issueOwnerChallenge(writer, {
      protocolMajor: 1, commandId: 'n-ch', method: 'owner.challenge', target: actualWorld,
      params: { operation: 'privacy.setGrant', targetId: nodeTarget, targetVersion: 0,
        operationDigest: createHash('sha256').update(canonicalJson({ method: 'privacy.setGrant', target: actualWorld, expectedVersion: 0, params: { grant: nodeGrant } })).digest('hex') },
    }, caller, control, () => 1_000).result!;
    const decisionsBeforeNodeGrant = Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner.decision'").get()?.n);
    const nGrantRes = executeSetGrant(writer, {
      protocolMajor: 1, commandId: 'n-grant', method: 'privacy.setGrant', target: actualWorld, expectedVersion: 0,
      params: { grant: nodeGrant, proof: { challenge: nCh, signature: sign('sha256', Buffer.from(canonicalJson(nCh)), privateKey).toString('base64') } },
    }, caller, control, () => 1_100);
    if (ctx.cred) {
      expect(nGrantRes).toMatchObject({ status: 'applied', result: { version: 1 } });
      expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='privacy.grant' AND id=?").get(grantRef(nodeGrant).id)).toBeDefined();
    } else {
      expect(nGrantRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'grant.scopeId' } });
      expect(Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner.decision'").get()?.n)).toBe(decisionsBeforeNodeGrant);
      expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='privacy.grant' AND id=?").get(grantRef(nodeGrant).id)).toBeUndefined();
    }

    // 3. Node budget limit check
    const nodeLimit = { scope: { kind: 'node', scopeId: 'u1', currency: 'USD' }, limit: 1000 };
    const lTarget = 'budget.limit:node:u1';
    const lCh = issueOwnerChallenge(writer, {
      protocolMajor: 1, commandId: 'l-ch', method: 'owner.challenge', target: actualWorld,
      params: { operation: 'budget.setLimit', targetId: lTarget, targetVersion: 0,
        operationDigest: createHash('sha256').update(canonicalJson({ method: 'budget.setLimit', target: actualWorld, expectedVersion: 0, params: { limit: nodeLimit } })).digest('hex') },
    }, caller, control, Date.now).result!;
    const decisionsBeforeLimit = Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner.decision'").get()?.n);
    const lRes = executeAccountingLimit(writer, {
      protocolMajor: 1, commandId: 'l-set', method: 'budget.setLimit', target: actualWorld, expectedVersion: 0,
      params: { limit: nodeLimit, proof: { challenge: lCh, signature: sign('sha256', Buffer.from(canonicalJson(lCh)), privateKey).toString('base64') } },
    }, caller, control, budget, units);
    if (ctx.budget) {
      expect(lRes).toMatchObject({ status: 'applied', result: { version: 1 } });
    } else {
      expect(lRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'budget.limit.node' } });
      expect(Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner.decision'").get()?.n)).toBe(decisionsBeforeLimit);
      expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.limit' AND id=?").get(ledgerId(nodeLimit.scope))).toBeUndefined();
    }

    // 4. Round admission charges ONLY applicable ledger buckets (and neither refuses all non-selectable node usage).
    if (ctx.budget || ctx.cred) {
      writer.commit({ protocolMajor: 1, method: 'test.round', commandId: 'r-1', target: actualWorld, params: {} }, caller, tx => {
        const reg = registerAccount(tx, { execution: source, driverId: 'codex', configRef: 'c1', authMode: 'apiKey' });
        tx.apply(reg.changes);
        const occ = assignOccupant(tx, roleAddr, {
          execution: source, ...nodeScope, accountRef: reg.result.accountRef, accountConfigVersion: '1',
          accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
          grantVersion: ctx.cred ? 1 : 0, ruleVersion: 0, sessionId: 's1',
        }, 0);
        tx.apply(occ);
        const round = { role: roleAddr, occupancyGeneration: 1, sessionId: 's1', roundId: 'rd1', attemptId: 'att1' };
        const binding = {
          round, ...nodeScope, relationVersion: 1, execution: source, accountRef: reg.result.accountRef,
          accountConfigVersion: '1', accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1',
          ruleVersion: 0, grantVersion: ctx.cred ? 1 : 0,
        };
        const res = budget.reserve(tx, {
          binding, intentId: 'int1', currency: 'USD', estimatedMicros: 50, windows: [],
          basis: { kind: 'estimated', sourceRef: 'est', observedAtMs: 5 },
        });
        expect(res.admitted).toBe(true);
        tx.apply(res.changes);
        tx.apply(budget.consumePermit(tx, res.permit));
        tx.apply(budget.settle(tx, res.permit.consumptionId, {
          kind: 'driver.terminal', state: 'completed', sourceRef: 'end',
          header: { protocolMajor: 1, sender: source, receiver: source, engineLaunchId: 'e1', connectionGeneration: 1, requestId: 'req1' },
          target: { round, vendorSessionId: 'vs1', vendorConnectionGeneration: 1 },
          reading: { consumptionId: res.permit.consumptionId, sourceId: 'end', model: 'm1', tokens: { input: 10 },
            basis: { kind: 'reported', sourceRef: 'end', observedAtMs: 6 } },
        }));
        const worldLedger = readLedger(tx, { kind: 'world', scopeId: actualWorldId, currency: 'USD' }).value;
        expect(worldLedger.used).toBe(50);
        const nodeLedgerRow = tx.readRow({ domain: 'budget.ledger', id: ledgerId({ kind: 'node', scopeId: 'u1', currency: 'USD' }) });
        if (ctx.budget) expect(nodeLedgerRow?.value.used).toBe(50);
        else expect(nodeLedgerRow).toBeUndefined();
        return { status: 'applied', commandId: 'r-1', commitSequence: tx.commitSequence, result: {} };
      });
    } else {
      const rWorld = { ...actualWorld, roleId: 'r-world' };
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'create-r-world', method: 'organization.create', target: actualWorld, expectedVersion: 0,
        params: { kind: 'role', id: rWorld.roleId, displayName: 'WorldRole', executionScope: { scope: 'world', worldId: actualWorldId } },
      }, caller, orgHandlers['organization.create']).status).toBe('applied');
      const accPort = accountHandlers({
        agentLogin(tx: { readRow(ref: { domain: string; id: string }): { value: Record<string, unknown> } | undefined }, _agent: unknown, _prev: unknown, loginRef?: string) {
          const account = loginRef ? tx.readRow({ domain: 'occupancy.account', id: loginRef })?.value as { registration?: unknown; accountRef?: string } | undefined : undefined;
          return account?.registration ? { registration: account.registration, accountRef: account.accountRef } : undefined;
        },
      });
      const registeredAcc = execute(writer, {
        protocolMajor: 1, commandId: 'reg-acc', method: 'occupancy.registerAccount', target: actualWorld,
        params: { execution: source, driverId: 'codex', configRef: 'c1', authMode: 'apiKey' },
      }, caller, accPort['occupancy.registerAccount']);
      expect(registeredAcc.status).toBe('applied');
      const accountRef = String(registeredAcc.result!.accountRef);

      const assign = assignmentHandlers({
        settingsFor: () => ({ execution: source, accountRef, accountConfigVersion: '1', accountWindowIds: [],
          model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1, grantVersion: 0, ruleVersion: 0 }),
        sessions: { revoke: () => ({ rows: [] }) },
        artifacts: { registered: () => [] },
      });
      const mail = mailHandlers(join(repoRoot, 'presets'), actualWorld);
      const triggers = triggerHandlers(() => 1_000);
      const counts = () => db.prepare(`SELECT domain, count(*) AS n FROM current_rows
        WHERE domain IN ('budget.reservation','budget.ledger','occupancy.current','occupancy.accountBinding',
          'conversations.message','assignments.assignment','wakeups.schedule','wakeups.source','wakeups.loop')
        GROUP BY domain ORDER BY domain`).all();
      const baseline = counts();

      expect(execute(writer, {
        protocolMajor: 1, commandId: 'upd-role-u1', method: 'organization.update', target: actualWorld, expectedVersion: 1,
        params: { subject: { kind: 'role', id: rWorld.roleId }, changes: { executionScope: nodeScope } },
      }, caller, orgHandlers['organization.update'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope.scopeId' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'upd-node-u1', method: 'organization.update', target: actualWorld, expectedVersion: 1,
        params: { subject: { kind: 'node', id: 'u1' }, changes: { executionScope: nodeScope } },
      }, caller, orgHandlers['organization.update'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope.scopeId' } });

      expect(execute(writer, {
        protocolMajor: 1, commandId: 'bind-u1', method: 'occupancy.selectAgent', target: rWorld, expectedVersion: 0,
        params: { scope: nodeScope, occupancyGeneration: 0, mode: 'carry', agent: { driverId: 'codex', execution: source }, loginRef: accountRef, model: 'm1' },
      }, caller, accPort['occupancy.selectAgent'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });

      expect(execute(writer, {
        protocolMajor: 1, commandId: 'send-u1', method: 'conversation.send', target: actualWorld,
        params: { ...nodeScope, conversationId: 'owner/' + rWorld.roleId, messageId: 'm-u1', body: 'hi', recipients: [rWorld], workspace },
      }, caller, mail('conversation.send'))).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'disp-u1', method: 'assignments.dispatch', target: rWorld,
        params: { ...nodeScope, offeredTo: rWorld, conversationId: 'd-u1', messageId: 'md-u1', body: 'do', workspace },
      }, caller, assign['assignments.dispatch'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });

      expect(execute(writer, {
        protocolMajor: 1, commandId: 'sch-u1', method: 'wakeups.schedule', target: rWorld, expectedVersion: 0,
        params: { ruleId: 'rule-u1', localTime: '09:00', timeZone: 'UTC', missed: 'skip', overlap: 'later', gap: 'skip', prompt: 'go', scope: nodeScope },
      }, caller, triggers['wakeups.schedule'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'src-u1', method: 'wakeups.subscribeSource', target: rWorld, expectedVersion: 0,
        params: { sourceId: 'src-u1', executable: 'echo', argv: ['hi'], credentialRefs: [], workspace, scope: nodeScope },
      }, caller, triggers['wakeups.subscribeSource'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'loop-u1', method: 'wakeups.setLoop', target: rWorld, expectedVersion: 0,
        params: { loopId: 'loop-u1', active: true, scope: nodeScope },
      }, caller, triggers['wakeups.setLoop'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });

      const round = { role: rWorld, occupancyGeneration: 1, sessionId: 's1', roundId: 'rd1', attemptId: 'att1' };
      const binding = {
        round, ...nodeScope, relationVersion: 1, execution: source, accountRef,
        accountConfigVersion: '1', accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1',
        ruleVersion: 0, grantVersion: 0,
      };
      expect(() => writer.commit({ protocolMajor: 1, method: 'test.res', commandId: 'res-u1', target: actualWorld, params: {} }, caller, tx => {
        tx.apply(assignOccupant(tx, rWorld, {
          execution: source, ...nodeScope, accountRef, accountConfigVersion: '1',
          accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
          grantVersion: 0, ruleVersion: 0, sessionId: 's1',
        }, 0));
        budget.reserve(tx, {
          binding, intentId: 'int-u1', currency: 'USD', estimatedMicros: 50, windows: [],
          basis: { kind: 'estimated', sourceRef: 'est', observedAtMs: 5 },
        });
        return { status: 'applied', commandId: 'res-u1', commitSequence: tx.commitSequence, result: {} };
      })).toThrow('binding.scopeId');
      expect(() => writer.commit({ protocolMajor: 1, method: 'test.admit', commandId: 'admit-u1', target: actualWorld, params: {} }, caller, tx => {
        tx.apply(assignOccupant(tx, rWorld, {
          execution: source, ...nodeScope, accountRef, accountConfigVersion: '1',
          accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
          grantVersion: 0, ruleVersion: 0, sessionId: 's1',
        }, 0));
        admitWorkRound(tx, budget, round, {
          intentId: 'int-admit-u1', currency: 'USD', estimatedMicros: 50, windows: [],
          basis: { kind: 'estimated', sourceRef: 'est', observedAtMs: 5 },
        });
        return { status: 'applied', commandId: 'admit-u1', commitSequence: tx.commitSequence, result: {} };
      })).toThrow('binding.scopeId');
      expect(counts()).toEqual(baseline);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain IN ('budget.reservation','budget.ledger')").get()?.n).toBe(0);
    }
  } finally {
    db.close();
  }
});
