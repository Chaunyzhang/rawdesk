import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { argValue, withRealStack } from '../support/settings-resume-harness.js';
import { expect, it } from 'vitest';

const macTest = it.runIf(process.platform === 'darwin');

macTest('keeps session across workspace switch with resume and opens new sessions on carryContext switch and occupancy.reset', async () => {
  await withRealStack(['claude', 'claude-alt'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'exclusion-org', steps: companyLikeApplySteps({ rules: '初始规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'exclusion-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const coord: RoleAddress = { ...f.world, roleId: ids.coordinatorId };

    const nodeVer = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(ids.nodeId) as { version: number }).version);
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'node', id: ids.nodeId },
      changes: { roots: { preferredRoot: f.office, roots: [{ kind: 'folder', workspace: f.office }, { kind: 'repository', workspace: f.repo }] } },
    }, nodeVer)).toMatchObject({ status: 'applied' });

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const send = async (id: string, ws = f.office) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: ws, recipients: [coord], mentions: [coord],
      messageId: id, conversationId: 'owner/' + coord.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const roundsOf = async () => ((await f.query('conversation.readRounds', coord, {})) as { rounds: any[] }).rounds;
    const bindingVer = () =>
      Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([coord.roleId, 'node', ids.nodeId])) as { version: number }).version);

    // 1. Workspace change preserves sessionId and resumes vendor session (--resume) with the new cwd.
    await send('w1-office', f.office);
    const r1 = await f.waitUntil('claude office round', async () => {
      const r = await roundsOf(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));
    await send('w2-repo', f.repo);
    const r2 = await f.waitUntil('claude repo round', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(2);
      const x = r.find(k => k.round.attemptId !== r1.round.attemptId); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r2.round.sessionId).toBe(r1.round.sessionId);
    const lRepo = f.launches('claude').at(-1)!;
    expect(lRepo.cwd).toBe(f.repoDir);
    expect(argValue(lRepo.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(lRepo.argv, '--session-id')).toBeUndefined();

    // 2. Account switch via carryContext: true, occupancy.reset, and carry handoff open new occupancyGeneration & sessionId.
    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts['claude-alt'], scope: nodeScope,
      occupancyGeneration: 1, carryContext: true,
    }, bindingVer())).toMatchObject({ status: 'applied' });
    await send('w3-switched', f.office);
    const r3 = await f.waitUntil('claude after carryContext handoff', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(3);
      const x = r.find(k => k.round.occupancyGeneration === 2); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r3.round.sessionId).not.toBe(r2.round.sessionId);
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--session-id')).toBeTruthy();
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--resume')).toBeUndefined();

    expect(await f.cmd('occupancy.reset', coord, { occupancyGeneration: 2 })).toMatchObject({ status: 'applied' });
    await send('w3b-reset', f.office);
    const rReset = await f.waitUntil('claude-alt after occupancy.reset', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(4);
      const x = r.find(k => k.round.occupancyGeneration === 3); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(rReset.round.sessionId).not.toBe(r3.round.sessionId);
    expect(argValue(f.launches('claude-alt').at(-1)!.argv, '--session-id')).toBeTruthy();
    expect(argValue(f.launches('claude-alt').at(-1)!.argv, '--resume')).toBeUndefined();

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope,
      occupancyGeneration: 3, carryContext: true,
    }, bindingVer())).toMatchObject({ status: 'applied' });
    await send('w4-carry', f.office);
    const r4 = await f.waitUntil('claude after carry handoff', async () => {
      const r = await roundsOf(); expect(r).toHaveLength(5);
      const x = r.find(k => k.round.occupancyGeneration === 4); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r4.round.sessionId).not.toBe(r3.round.sessionId);
    expect(argValue(f.launches('claude').at(-1)!.argv, '--session-id')).toBeTruthy();
    expect(argValue(f.launches('claude').at(-1)!.argv, '--resume')).toBeUndefined();
  });
}, 20_000);

macTest('refuses local Claude missingSession without consuming permit, triggering archive race, or opening a blank session', async () => {
  await withRealStack(['claude'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'claude-missing-org', steps: companyLikeApplySteps({ rules: '初始规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'claude-missing-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const coord: RoleAddress = { ...f.world, roleId: ids.coordinatorId };

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const send = async (id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [coord], mentions: [coord],
      messageId: id, conversationId: 'owner/' + coord.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const roundsOf = async () => ((await f.query('conversation.readRounds', coord, {})) as { rounds: any[] }).rounds;

    await send('c-ok-1');
    const r1 = await f.waitUntil('claude round 1 terminal', async () => {
      const r = await roundsOf(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));

    rmSync(join(f.cfgDirs.claude, 'sessions', vr1.vendorSessionId), { force: true });
    const roleVer = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(coord.roleId) as { version: number }).version);
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: coord.roleId }, settings: { prompt: '触发缺失会话核对的新提示词' },
    }, roleVer)).toMatchObject({ status: 'applied' });
    await send('c-missing-2');

    await f.waitUntil('local Claude Resume refused recorded cleanly', () => {
      const refRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.resumeRefused' AND id=?")
        .get(JSON.stringify([coord.roleId, r1.round.sessionId, r1.round.occupancyGeneration, vr1.vendorSessionId])) as { value_json: string } | undefined;
      expect(refRow).toBeDefined();
      const refused = JSON.parse(refRow!.value_json);
      expect(refused.error).toMatchObject({ code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' });
      const attempt = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(attempt.state).toBe('released');
      const delivery = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").get(JSON.stringify(['c-missing-2', coord.roleId])) as { value_json: string }).value_json));
      expect(delivery.state).toBe('queued');
      const inbox = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.sourceId'=?").all(refused.attemptId).map(r => JSON.parse(String((r as { value_json: string }).value_json)));
      expect(inbox).toEqual([expect.objectContaining({ kind: 'execution.invalidReport', status: 'open' })]);
      const res = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation' AND value_json->>'$.permit.binding.round.attemptId'=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(res.state).toBe('released');
      expect(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.permitUse' AND id=?").get(res.permit.permitId)).toBeUndefined();
    });

    // Follow-up mail stays blocked with zero blank --session-id spawns and zero archive.sock ECONNREFUSED race.
    const attemptsBeforeFollowup = f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=?").all(coord.roleId).length;
    await send('c-after-refusal');
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: coord.roleId }, settings: { prompt: '核对追发邮件仍被阻断' },
    }, roleVer + 1)).toMatchObject({ status: 'applied' });
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=?").all(coord.roleId)).toHaveLength(attemptsBeforeFollowup);
    const claudeLaunchesAfter = f.launches('claude').slice(1);
    expect(claudeLaunchesAfter).toHaveLength(1);
    expect(argValue(claudeLaunchesAfter[0]!.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(claudeLaunchesAfter[0]!.argv, '--session-id')).toBeUndefined();
    expect(f.engineStderr()).not.toContain('Raw archive');
  });
}, 20_000);

macTest('refuses local Codex missingSession without opening a blank thread/start', async () => {
  await withRealStack(['codex'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'codex-missing-org', steps: companyLikeApplySteps({ rules: '初始规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'codex-missing-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const lead: RoleAddress = { ...f.world, roleId: ids.leadId };

    expect(await f.cmd('occupancy.selectAgent', lead, {
      agent: { execution: f.local, driverId: 'codex' }, loginRef: f.accounts.codex, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const send = async (id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [lead], mentions: [lead],
      messageId: id, conversationId: 'owner/' + lead.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const roundsOf = async () => ((await f.query('conversation.readRounds', lead, {})) as { rounds: any[] }).rounds;

    await send('codex-ok-1');
    const l1 = await f.waitUntil('Codex round 1 terminal', async () => {
      const r = await roundsOf(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(l1.round.attemptId) as { value_json: string }).value_json));
    rmSync(join(f.cfgDirs.codex, 'sessions', vr1.vendorSessionId), { force: true });
    const roleVer = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(lead.roleId) as { version: number }).version);
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: lead.roleId }, settings: { prompt: 'Codex缺失会话测试提示' },
    }, roleVer)).toMatchObject({ status: 'applied' });
    await send('codex-missing-2');

    await f.waitUntil('local Codex Resume refused recorded cleanly', () => {
      const refRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.resumeRefused' AND id=?")
        .get(JSON.stringify([lead.roleId, l1.round.sessionId, l1.round.occupancyGeneration, vr1.vendorSessionId])) as { value_json: string } | undefined;
      expect(refRow).toBeDefined();
      const refused = JSON.parse(refRow!.value_json);
      expect(refused.error).toMatchObject({ code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' });
      const attempt = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(attempt.state).toBe('released');
      const delivery = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").get(JSON.stringify(['codex-missing-2', lead.roleId])) as { value_json: string }).value_json));
      expect(delivery.state).toBe('queued');
      const inbox = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.sourceId'=?").all(refused.attemptId).map(r => JSON.parse(String((r as { value_json: string }).value_json)));
      expect(inbox).toEqual([expect.objectContaining({ kind: 'execution.invalidReport', status: 'open' })]);
      expect(f.frames('codex').filter(m => m.kind === 'thread/start')).toHaveLength(1);
      expect(f.frames('codex').filter(m => m.kind === 'missingRefusal')).toHaveLength(1);
    });
    expect(f.engineStderr()).not.toContain('Raw archive');
  });
}, 20_000);
