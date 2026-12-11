import type { RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { BUILTIN_RAW_ROLE_ID } from '../../../../packages/domains/organization/src/world.js';
import { expect, it } from 'vitest';
import { argValue, isAlive, withRealStack } from '../support/settings-resume-harness.js';

const macTest = it.runIf(process.platform === 'darwin');

macTest('keeps RAW session on world with unchanged prompt and bills world on node mail, then opens new session on account handoff', async () => {
  await withRealStack(['claude', 'claude-alt'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'raw-lock-org',
      steps: companyLikeApplySteps({ includeRawLink: true, rules: 'NodeARuleShouldNotEnterRawPrompt' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'raw-lock-org');
    const worldScope = { scope: 'world' as const, worldId: f.world.worldId };
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const raw: RoleAddress = { ...f.world, roleId: BUILTIN_RAW_ROLE_ID };

    expect(await f.cmd('occupancy.selectAgent', raw, {
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts.claude,
      scope: worldScope,
      occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied', result: { state: 'selected' } });

    const sendRaw = async (scope: typeof worldScope | typeof nodeScope, id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...scope,
      ...(scope.scope === 'world' && { workspace: f.office }),
      recipients: [raw],
      mentions: [raw],
      messageId: id,
      conversationId: 'owner/raw',
      body: id,
    })).toMatchObject({ status: 'received' });

    const roundsOf = async () => ((await f.query('conversation.readRounds', raw, {})) as { rounds: any[] }).rounds;
    const rawOccupant = () => JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(raw.roleId) as { value_json: string }).value_json));
    const bindingVer = () => Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([raw.roleId, 'world', null])) as { version: number }).version);
    const submitted = (attemptId: string) => JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.submittedSettings' AND id=?").get(attemptId) as { value_json: string }).value_json));

    // Round 1: world scope baseline
    await sendRaw(worldScope, 'raw-w1');
    const r1 = await f.waitUntil('RAW world round 1', async () => {
      const r = await roundsOf(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const sid1 = r1.round.sessionId as string;
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));
    const digest1 = submitted(r1.round.attemptId).promptDigest;

    // Round 2: node-scoped mail to RAW keeps occupancy.current, attempt binding, and budget strictly on world, and promptDigest free of node rules.
    await sendRaw(nodeScope, 'raw-n2');
    const r2 = await f.waitUntil('RAW node round 2', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(2);
      const x = r.find(k => k.round.attemptId !== r1.round.attemptId); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r2.round.sessionId).toBe(sid1);
    expect(submitted(r2.round.attemptId).promptDigest).toBe(digest1);
    expect(rawOccupant()).toMatchObject({ scope: 'world', worldId: f.world.worldId, sessionId: sid1 });
    expect(rawOccupant()).not.toHaveProperty('scopeId');
    const l2 = f.launches('claude').at(-1)!;
    if (l2.pid !== f.launches('claude')[0]!.pid) {
      expect(argValue(l2.argv, '--resume')).toBe(vr1.vendorSessionId);
      expect(l2.cwd).toBe(f.officeDir);
    }
    const att2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(att2.binding).toMatchObject({ scope: 'world', worldId: f.world.worldId });
    expect(att2.binding).not.toHaveProperty('scopeId');
    const res2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation'").all().find((row: any) => JSON.parse(String(row.value_json)).permit?.binding?.round?.attemptId === r2.round.attemptId) as { value_json: string }).value_json));
    expect(res2.permit.binding).toMatchObject({ scope: 'world', worldId: f.world.worldId });
    expect(res2.permit.binding).not.toHaveProperty('scopeId');

    // Restart engine while idle process may or may not still be live -> Round 3 resumes same session.
    await f.restartEngine();
    await sendRaw(worldScope, 'raw-r3-restart');
    const r3 = await f.waitUntil('RAW round 3 after engine restart', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(3);
      const x = r.find(k => k.round.attemptId !== r1.round.attemptId && k.round.attemptId !== r2.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r3.round.sessionId).toBe(sid1);
    expect(argValue(f.launches('claude').at(-1)!.argv, '--resume')).toBe(vr1.vendorSessionId);

    // Public IPC occupancy.selectAgent WITHOUT mode succeeds through harnessValidator, preserves sessionId, and applies on next round.
    expect(await f.cmd('occupancy.selectAgent', raw, {
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts.claude,
      scope: worldScope,
      occupancyGeneration: 1,
      model: 'claude-opus-live',
      reasoningEffort: 'high',
    }, bindingVer())).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: sid1 } });
    expect(rawOccupant()).toMatchObject({ sessionId: sid1, occupancyGeneration: 1, model: 'claude-opus-live', reasoningEffort: 'high' });

    await sendRaw(worldScope, 'raw-in-session-3b');
    const r3b = await f.waitUntil('RAW round 3b with in-session model & effort', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(4);
      const x = r.find(k => ![r1.round.attemptId, r2.round.attemptId, r3.round.attemptId].includes(k.round.attemptId));
      expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r3b.round.sessionId).toBe(sid1);
    const l3b = f.launches('claude').at(-1)!;
    expect(argValue(l3b.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(l3b.argv, '--model')).toBe('claude-opus-live');
    expect(argValue(l3b.argv, '--effort')).toBe('high');

    // Account swap with carryContext: true opens a new session with sessionReason='accountChanged' and new --session-id.
    expect(await f.cmd('occupancy.selectAgent', raw, {
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts['claude-alt'],
      scope: worldScope,
      occupancyGeneration: 1,
      model: 'fixture-model',
      carryContext: true,
    }, bindingVer())).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
    expect(rawOccupant()).toMatchObject({ occupancyGeneration: 2, sessionReason: 'accountChanged' });
    expect(rawOccupant().sessionId).not.toBe(sid1);

    await sendRaw(worldScope, 'raw-alt-4');
    const r4 = await f.waitUntil('RAW round 4 on alt account', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(5);
      const x = r.find(k => k.round.occupancyGeneration === 2); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r4.round.sessionId).toBe(rawOccupant().sessionId);
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--resume')).toBeUndefined();
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--session-id')).toBeTruthy();
  });
}, 25_000);

macTest('preserves session and resumes across engine restart, scope change, and workspace switch on codex and agy', async () => {
  await withRealStack(['codex', 'agy'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'multi-driver-org',
      steps: [
        ...companyLikeApplySteps({ rules: 'UnitARule' }),
        { op: 'node', key: 'bizB', org: { key: 'company' }, displayName: 'BizB', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'bizB' }, rules: 'UnitBRule' },
      ],
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'multi-driver-org');
    const bizBId = String((f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' AND value_json->>'$.organization.values.displayName'='BizB'").get() as { id: string }).id);
    const scopeA = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const scopeB = { scope: 'node' as const, worldId: f.world.worldId, scopeId: bizBId };
    const pm: RoleAddress = { ...f.world, roleId: ids.coordinatorId };
    const worker: RoleAddress = { ...f.world, roleId: ids.executorId };

    const updateRoots = async (nodeId: string, preferredRoot: typeof f.office) => {
      const ver = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(nodeId) as { version: number }).version);
      expect(await f.cmd('organization.update', f.world, {
        subject: { kind: 'node', id: nodeId },
        changes: { roots: { preferredRoot, roots: [{ kind: 'folder', workspace: f.office }, { kind: 'repository', workspace: f.repo }] } },
      }, ver)).toMatchObject({ status: 'applied' });
    };
    await updateRoots(ids.nodeId, f.office);
    await updateRoots(bizBId, f.repo);

    expect(await f.cmd('occupancy.selectAgent', pm, {
      agent: { execution: f.local, driverId: 'codex' }, loginRef: f.accounts.codex, scope: scopeA, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await f.cmd('occupancy.selectAgent', worker, {
      agent: { execution: f.local, driverId: 'agy' }, loginRef: f.accounts.agy, scope: scopeA, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const send = async (role: RoleAddress, scope: typeof scopeA | typeof scopeB, ws: typeof f.office, id: string) =>
      expect(await f.cmd('conversation.send', f.world, {
        ...scope, workspace: ws, recipients: [role], mentions: [role], messageId: id, conversationId: 'owner/' + role.roleId, body: id,
      })).toMatchObject({ status: 'received' });
    const roundsOf = async (role: RoleAddress) => ((await f.query('conversation.readRounds', role, {})) as { rounds: any[] }).rounds;
    const roleVer = (roleId: string) => Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(roleId) as { version: number }).version);

    // 1. Round 1 for codex (pm) and agy (worker) in scopeA + office
    await send(pm, scopeA, f.office, 'codex-1');
    const c1 = await f.waitUntil('codex r1', async () => {
      const r = await roundsOf(pm); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vrC1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(c1.round.attemptId) as { value_json: string }).value_json));

    await send(worker, scopeA, f.office, 'agy-1');
    const a1 = await f.waitUntil('agy r1', async () => {
      const r = await roundsOf(worker); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vrA1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(a1.round.attemptId) as { value_json: string }).value_json));

    // 2. Restart engine AND revise prompts for both roles (simulating config change across restart)
    await f.restartEngine();
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: pm.roleId },
      settings: { prompt: 'RestartedCodexPrompt' },
    }, roleVer(pm.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: worker.roleId },
      settings: { prompt: 'RestartedAgyPrompt' },
    }, roleVer(worker.roleId))).toMatchObject({ status: 'applied' });

    // 3. Codex receives BizB mail + workspace switch after restart: seat stays on scopeA (UnitARule) with new cwd,
    // then migrating the seat's executionScope via organization.update preserves sessionId and resumes with UnitBRule.
    await send(pm, scopeB, f.repo, 'codex-2');
    const c2 = await f.waitUntil('codex r2', async () => {
      const r = await roundsOf(pm); expect(r).toHaveLength(2);
      const x = r.find(k => k.round.attemptId !== c1.round.attemptId); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(c2.round.sessionId).toBe(c1.round.sessionId);
    const codexResume = f.frames('codex').filter(m => m.kind === 'thread/resume').at(-1)!;
    expect(isAlive(f.frames('codex').find(m => m.kind === 'thread/start')!.pid)).toBe(false);
    expect((codexResume.params as any)).toMatchObject({ threadId: vrC1.vendorSessionId, cwd: f.repoDir });
    expect(String((codexResume.params as any).developerInstructions)).toContain('RestartedCodexPrompt');
    expect(String((codexResume.params as any).developerInstructions)).toContain('UnitARule');
    expect(String((codexResume.params as any).developerInstructions)).not.toContain('UnitBRule');

    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: pm.roleId },
      changes: { executionScope: scopeB },
    }, roleVer(pm.roleId))).toMatchObject({ status: 'applied' });
    await send(pm, scopeB, f.repo, 'codex-3');
    const c3 = await f.waitUntil('codex r3', async () => {
      const r = await roundsOf(pm); expect(r).toHaveLength(3);
      const x = r.find(k => k.round.attemptId !== c1.round.attemptId && k.round.attemptId !== c2.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(c3.round.sessionId).toBe(c1.round.sessionId);
    const codexResumeAfterScopeChange = f.frames('codex').filter(m => m.kind === 'thread/resume').at(-1)!;
    expect((codexResumeAfterScopeChange.params as any)).toMatchObject({ threadId: vrC1.vendorSessionId, cwd: f.repoDir });
    expect(String((codexResumeAfterScopeChange.params as any).developerInstructions)).toContain('RestartedCodexPrompt');
    expect(String((codexResumeAfterScopeChange.params as any).developerInstructions)).toContain('UnitBRule');

    // 4. agy receives workspace repo change in scopeA after restart -> keeps sessionId and calls session/resume with new cwd & updated system prompt
    await send(worker, scopeA, f.repo, 'agy-2');
    const a2 = await f.waitUntil('agy r2', async () => {
      const r = await roundsOf(worker); expect(r).toHaveLength(2);
      const x = r.find(k => k.round.attemptId !== a1.round.attemptId); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(a2.round.sessionId).toBe(a1.round.sessionId);
    const agyResume = f.frames('agy').filter(m => m.kind === 'session/resume').at(-1)!;
    expect(isAlive(f.frames('agy').find(m => m.kind === 'session/new')!.pid)).toBe(false);
    expect(agyResume.sessionId).toBe(vrA1.vendorSessionId);
    expect((agyResume.params as any).cwd).toBe(f.repoDir);
    expect(String((agyResume.params as any)._meta?.antigravity?.systemPrompt?.append ?? '')).toContain('RestartedAgyPrompt');
  });
}, 25_000);
