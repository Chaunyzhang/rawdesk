import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { argValue, createSkillPackage, isAlive, withRealStack } from '../support/settings-resume-harness.js';
import { expect, it } from 'vitest';

const macTest = it.runIf(process.platform === 'darwin');

macTest('resumes Claude session across round boundary with updated prompt, soul, configuration, skills, responsibility, warm reuse, and delta billing', async () => {
  await withRealStack(['claude'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'claude-resume-org', steps: companyLikeApplySteps({ rules: '初始单元规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'claude-resume-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const coord: RoleAddress = { ...f.world, roleId: ids.coordinatorId };

    createSkillPackage(join(f.officeDir, 'skill-pkg'));
    expect(await f.cmd('extensions.installSkill', f.world, {
      source: { ...f.office, relativePath: 'skill-pkg' }, roleIds: [],
    })).toMatchObject({ status: 'applied' });

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendTo = async (id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [coord], mentions: [coord],
      messageId: id, conversationId: 'owner/' + coord.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const readRounds = async () => ((await f.query('conversation.readRounds', coord, {})) as { rounds: any[] }).rounds;
    const objVersion = (domain: string, id: string) =>
      Number((f.db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { version: number }).version);

    await sendTo('c-r1');
    const r1 = await f.waitUntil('Claude round 1 terminal', async () => {
      const r = await readRounds(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));

    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: coord.roleId },
      settings: {
        prompt: '新版协调提示词', soul: '新版协调人设',
        configurations: [{ name: 'deep', roleDescription: '深度协调模式' }], selectedConfiguration: 'deep',
        skills: [{ packageId: 'skill-demo', version: '1.0.0' }],
      },
    }, objVersion('organization.role', coord.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'node', id: ids.nodeId }, settings: { rules: '新版单元规则' },
    }, objVersion('organization.node', ids.nodeId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: coord.roleId }, changes: { responsibility: '新版协调职责' },
    }, objVersion('organization.role', coord.roleId))).toMatchObject({ status: 'applied' });

    await sendTo('c-r2');
    const r2 = await f.waitUntil('Claude round 2 resumed', async () => {
      const r = await readRounds();
      const x = r.find(item => item.round.attemptId !== r1.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy();
      return x!;
    });
    expect(r2.round.sessionId).toBe(r1.round.sessionId);
    const vr2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(vr2).toMatchObject({ vendorSessionId: vr1.vendorSessionId, vendorConnectionGeneration: 2 });

    const claudeLaunches = f.launches('claude');
    expect(claudeLaunches).toHaveLength(2);
    expect(isAlive(claudeLaunches[0]!.pid)).toBe(false);
    expect(argValue(claudeLaunches[1]!.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(claudeLaunches[1]!.argv, '--session-id')).toBeUndefined();
    expect(argValue(claudeLaunches[1]!.argv, '--system-prompt-snapshot')).toBe('off');
    const append2 = String(f.frames('claude').find(m => m.kind === 'initialize' && m.pid === claudeLaunches[1]!.pid)?.appendSystemPrompt ?? '');
    for (const s of ['新版协调提示词', '新版协调人设', '深度协调模式', '演示技能', '新版单元规则', '新版协调职责']) {
      expect(append2).toContain(s);
    }
    // Gen-2 first resumed round bills single-turn assistantUsage (11/3/2/5), not cumulative transcript 22/6/4/10.
    const r2Usage = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").all('round/' + r2.round.attemptId) as { value_json: string }[];
    expect(r2Usage).toHaveLength(1);
    expect(JSON.parse(r2Usage[0]!.value_json)).toMatchObject({ reading: { tokens: { input: 11, cacheRead: 3, cacheCreation: 2, output: 5 } } });

    // Round 3 keeps the warm gen-2 PID and reconciles exact modelUsageDifferences delta (11/3/2/5 from cumulative 33-22).
    await sendTo('c-r3-warm');
    const r3 = await f.waitUntil('Claude round 3 warm reuse', async () => {
      const r = await readRounds();
      expect(r).toHaveLength(3);
      const x = r.find(item => item.round.attemptId !== r1.round.attemptId && item.round.attemptId !== r2.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy();
      return x!;
    });
    expect(r3.round.sessionId).toBe(r1.round.sessionId);
    expect(f.launches('claude')).toHaveLength(2);
    const r3Usage = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").all('round/' + r3.round.attemptId) as { value_json: string }[];
    expect(r3Usage.some(row => JSON.parse(row.value_json).reading.tokens.input === 11)).toBe(true);
    expect(r3Usage.every(row => JSON.parse(row.value_json).reading.tokens.input === 11)).toBe(true);
  });
}, 20_000);

macTest('keeps active Codex turn untouched during mid-round edits and resumes thread/resume with updated developerInstructions and delta billing', async () => {
  await withRealStack(['codex'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'codex-resume-org', steps: companyLikeApplySteps({ rules: '初始单元规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'codex-resume-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const lead: RoleAddress = { ...f.world, roleId: ids.leadId };

    expect(await f.cmd('occupancy.selectAgent', lead, {
      agent: { execution: f.local, driverId: 'codex' }, loginRef: f.accounts.codex, scope: nodeScope,
      reasoningEffort: 'medium', permissionMode: 'auto', occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendTo = async (id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [lead], mentions: [lead],
      messageId: id, conversationId: 'owner/' + lead.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const readRounds = async () => ((await f.query('conversation.readRounds', lead, {})) as { rounds: any[] }).rounds;
    const objVersion = (domain: string, id: string) =>
      Number((f.db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { version: number }).version);

    writeFileSync(join(f.cfgDirs.codex, 'hold-turn'), '');
    await sendTo('l-r1');
    await f.waitUntil('Codex in-turn gate active', () => { expect(existsSync(join(f.cfgDirs.codex, 'in-turn'))).toBe(true); });

    // Revise lead settings and node rules while Round 1 is genuinely active.
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: lead.roleId },
      settings: { prompt: '新版统筹提示词', soul: '新版统筹人设' },
    }, objVersion('organization.role', lead.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'node', id: ids.nodeId }, settings: { rules: '新版单元规则' },
    }, objVersion('organization.node', ids.nodeId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: lead.roleId }, changes: { responsibility: '新版统筹职责' },
    }, objVersion('organization.role', lead.roleId))).toMatchObject({ status: 'applied' });

    rmSync(join(f.cfgDirs.codex, 'hold-turn'));
    const r1 = await f.waitUntil('Codex round 1 terminal', async () => {
      const r = await readRounds(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));
    const start1 = f.frames('codex').find(m => m.kind === 'thread/start')!;
    expect((start1.params as any).developerInstructions).toContain('初始单元规则');
    expect((start1.params as any).developerInstructions).not.toContain('新版统筹提示词');

    await sendTo('l-r2');
    const r2 = await f.waitUntil('Codex round 2 resumed', async () => {
      const r = await readRounds();
      const x = r.find(item => item.round.attemptId !== r1.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy();
      return x!;
    });
    expect(r2.round.sessionId).toBe(r1.round.sessionId);
    const vr2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(vr2).toMatchObject({ vendorSessionId: vr1.vendorSessionId, vendorConnectionGeneration: 2 });

    const launches = f.launches('codex');
    expect(launches).toHaveLength(2);
    expect(isAlive(launches[0]!.pid)).toBe(false);
    const resume = f.frames('codex').find(m => m.kind === 'thread/resume')!;
    expect(resume.pid).toBe(launches[1]!.pid);
    expect((resume.params as any).threadId).toBe(vr1.vendorSessionId);
    for (const s of ['新版统筹提示词', '新版统筹人设', '新版单元规则', '新版统筹职责']) {
      expect((resume.params as any).developerInstructions).toContain(s);
    }
    const turns = f.frames('codex').filter(m => m.kind === 'turn/start');
    expect((turns[1]!.params as any).effort).toBe('medium');
    const usage2 = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").get('round/' + r2.round.attemptId) as { value_json: string } | undefined;
    expect(usage2 && JSON.parse(usage2.value_json)).toMatchObject({ reading: { tokens: { input: 12, cacheRead: 3, output: 7 } } });
  });
}, 20_000);

macTest('resumes agy session across round boundary via session/resume with updated _meta systemPrompt append', async () => {
  await withRealStack(['agy'], async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'agy-resume-org', steps: companyLikeApplySteps({ rules: '初始单元规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'agy-resume-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const execRole: RoleAddress = { ...f.world, roleId: ids.executorId };

    expect(await f.cmd('occupancy.selectAgent', execRole, {
      agent: { execution: f.local, driverId: 'agy' }, loginRef: f.accounts.agy, model: 'fixture-model-v2', scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendTo = async (id: string) => expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [execRole], mentions: [execRole],
      messageId: id, conversationId: 'owner/' + execRole.roleId, body: id,
    })).toMatchObject({ status: 'received' });
    const readRounds = async () => ((await f.query('conversation.readRounds', execRole, {})) as { rounds: any[] }).rounds;
    const objVersion = (domain: string, id: string) =>
      Number((f.db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { version: number }).version);

    await sendTo('e-r1');
    const r1 = await f.waitUntil('agy round 1 terminal', async () => {
      const r = await readRounds(); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));

    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: execRole.roleId },
      settings: { prompt: '新版执行提示词', soul: '新版执行人设' },
    }, objVersion('organization.role', execRole.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: execRole.roleId }, changes: { responsibility: '新版执行职责' },
    }, objVersion('organization.role', execRole.roleId))).toMatchObject({ status: 'applied' });

    await sendTo('e-r2');
    const r2 = await f.waitUntil('agy round 2 resumed', async () => {
      const r = await readRounds();
      const x = r.find(item => item.round.attemptId !== r1.round.attemptId);
      expect(x?.terminalSourceId).toBeTruthy();
      return x!;
    });
    expect(r2.round.sessionId).toBe(r1.round.sessionId);
    const vr2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(vr2).toMatchObject({ vendorSessionId: vr1.vendorSessionId, vendorConnectionGeneration: 2 });

    const agyFrames = f.frames('agy');
    const agyNew = agyFrames.find(m => m.kind === 'session/new' && m.sessionId === vr1.vendorSessionId)!;
    const agyResume = agyFrames.find(m => m.kind === 'session/resume' && m.sessionId === vr1.vendorSessionId)!;
    expect(agyResume).toBeDefined();
    expect(agyResume.pid).not.toBe(agyNew.pid);
    expect(isAlive(agyNew.pid)).toBe(false);
    expect(agyResume.kind).toBe('session/resume');
    const append = String((agyResume.params as any)._meta?.antigravity?.systemPrompt?.append ?? '');
    for (const s of ['新版执行提示词', '新版执行人设', '新版执行职责']) {
      expect(append).toContain(s);
    }
    expect(agyFrames.filter(m => m.kind === 'session/set_model' && m.pid === agyResume.pid).at(-1)!.params)
      .toMatchObject({ sessionId: vr1.vendorSessionId, modelId: 'fixture-model-v2' });
  });
}, 20_000);
